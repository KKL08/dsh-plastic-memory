/** 每次任务独占进程，内存峰值不混入其他档；重建由父进程采样磁盘。 */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ProjectAttributor } from '../src/capabilities/project-attribution.ts'
import { DIALOGUE_SPEAKERS } from '../src/contract-codes.ts'
import { keywordTerms } from '../src/search/dialogue-keyword-text.ts'
import { createKeywordCandidates } from '../src/search/keyword-candidates.ts'
import { listKeywordFiles } from '../src/storage/dialogue-keywords.ts'
import type { KeywordReader } from '../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../src/storage/dialogue-records.ts'
import { DialogueCatchup, CATCHUP_BACKGROUND_BUDGET_MS, CATCHUP_FOCUS_BUDGET_MS } from '../src/tools/dialogue-catchup.ts'
import { dialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { searchDialogue, retrieveDialogue, createContextFilter, DIALOGUE_PATH_BUDGET_MS } from '../src/tools/dialogue-search.ts'
import { segmentKey, type FusedDialogueMessage } from '../src/search/dialogue-rank.ts'
import { FullTextLedger } from '../src/search/full-text-ledger.ts'
import { buildWindows, DIALOGUE_MAX_WINDOWS } from '../src/search/dialogue-windows.ts'
import { estimateTokens } from '../src/snapshot.ts'
import { executeSearch } from '../src/tools/search.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { MemoryStore } from '../src/store.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../tests/helpers/in-memory-kv.ts'
import { record } from '../tests/helpers/record.ts'
import { readsOf } from '../tests/helpers/session-reads.ts'
import { syntheticSessionLog, shapedSessionLog, pressureLayout, pressureTargetOf, FOCUS_LIVE_SESSIONS, FOCUS_NEW_TURNS, FOREGROUND_INTERVAL_MS, BENCH_SKIPPED,
  SHAPED_QUERIES, PHASE_METHODS, BENCH_PRUNER_THRESHOLD_CHARS, type DialogueBenchCorpus } from './bench-dialogue.ts'

interface Job { mode: string; root: string; logs: string; db: string; count: number; turns: number; rounds: number; corpus: DialogueBenchCorpus }
const log = { warn() {}, info() {}, error() {} }

class MeasuredStore extends DialogueRecordStore {
  commits = 0
  superseded = 0
  measuring = false
  sessionStart: number | undefined
  sessionMax = 0
  tailStart = 0
  finishSession() {
    if (this.sessionStart !== undefined) this.sessionMax = Math.max(this.sessionMax, performance.now() - this.sessionStart)
    this.sessionStart = undefined
  }
  override startSession(...args: Parameters<DialogueRecordStore['startSession']>) {
    if (this.measuring) { this.finishSession(); this.sessionStart = performance.now() }
    return super.startSession(...args)
  }
  override commitBatch(...args: Parameters<DialogueRecordStore['commitBatch']>) {
    const result = super.commitBatch(...args)
    if (result) this.commits++
    else this.superseded++
    if (this.measuring) this.finishSession()
    return result
  }
  override coverage(...args: Parameters<DialogueRecordStore['coverage']>) {
    if (this.measuring) { this.finishSession(); this.tailStart = performance.now() }
    return super.coverage(...args)
  }
  /** 按库方法累计的调用次数和耗时，shaped 语料的分阶段读数用。 */
  phases = new Map<string, { calls: number; ms: number }>()
  /** 只在分阶段采样时保留命中，避免把大档每轮的倒排表都留在内存里。 */
  returned?: ReturnType<KeywordReader['search']>[]
  measured(store: KeywordReader): KeywordReader {
    return {
      stats: scope => this.timed('stats', () => store.stats(scope)),
      messages: ids => this.timed('messages', () => store.messages(ids)),
      search: (expressions, scope) => {
        const hits = this.timed('search', () => store.search(expressions, scope))
        this.returned?.push(hits)
        return hits
      },
    }
  }
  timed<T>(method: string, fn: () => T): T {
    const start = performance.now()
    try { return fn() }
    finally {
      const phase = this.phases.get(method) ?? { calls: 0, ms: 0 }
      phase.calls++
      phase.ms += performance.now() - start
      this.phases.set(method, phase)
    }
  }
  override indexedSegmentsOf(...args: Parameters<DialogueRecordStore['indexedSegmentsOf']>) {
    return this.timed('indexedSegmentsOf', () => super.indexedSegmentsOf(...args))
  }
  override segmentsOf(...args: Parameters<DialogueRecordStore['segmentsOf']>) {
    return this.timed('segmentsOf', () => super.segmentsOf(...args))
  }
  override neighborsOf(...args: Parameters<DialogueRecordStore['neighborsOf']>) {
    return this.timed('neighborsOf', () => super.neighborsOf(...args))
  }
  override turnsOf(...args: Parameters<DialogueRecordStore['turnsOf']>) {
    return this.timed('turnsOf', () => super.turnsOf(...args))
  }
}
import { createDialogueEvidence } from '../src/search/dialogue-evidence.ts'

/** 中位数和 p95，口径同会话档原有各项。 */
function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return { p50: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2, p95: sorted[Math.ceil(sorted.length * .95) - 1]! }
}

async function run(job: Job) {
  let item = '准备分词器'
  const db = new MeasuredStore({ path: job.db, log })
  Reflect.set(globalThis, Symbol.for('dialogue.bench.windowTime'), (ms: number) => {
    const phase = db.phases.get('buildWindows') ?? { calls: 0, ms: 0 }
    phase.calls++; phase.ms += ms; db.phases.set('buildWindows', phase)
  })
  let catchup: DialogueCatchup | undefined
  try {
    let tokenizer = await dialogueTokenizer({ log })
    if (job.mode === 'rebuild' || job.mode === 'measure') tokenizer = { ...tokenizer, tokenizerVersion: tokenizer.tokenizerVersion + 1 }
    let readMs = 0, readMax = 0, reads = 0
    const live = job.mode === 'huge' ? 0 : Math.min(job.count, FOCUS_LIVE_SESSIONS)
    const context = { workspacePath: job.root, session: { id: 's0', lastSeq: 0, ...readsOf({ surface: { nodes: [] } }) } }
    const current = { sessionId: 's0', workspacePath: job.root, isSubagent: false }
    const host = {
      contextOf: async () => context,
      sessionTitleOf: async (id: string) => id,
      archivedSessionIds: async () => null,
      listSessions: async () => Array.from({ length: job.count }, (_, i) => ({ id: `s${i}`, cwd: job.root, parentSessionId: undefined, delegationDepth: 0, isLive: i < live, isSubagent: false })),
      readSessionLog: async (id: string) => {
        const start = performance.now()
        const events = (await readFile(join(job.logs, `${id}.jsonl`), 'utf8')).split('\n').map(line => JSON.parse(line))
        const ms = performance.now() - start
        readMs += ms; readMax = Math.max(readMax, ms); reads++
        return { header: { id, isSeeded: false }, inheritedEventCount: 0, events }
      },
    }
    const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
    const workspacesOf: ProjectAttributor['ofListed'] = async sessions => sessions.map(s => s.cwd)
    // 同一档的串行库、并发库和巨大日志库各有自己的代号空间。
    const keywordDir = `${job.db}-keywords`
    const newCatchup = (dir = keywordDir) => new DialogueCatchup({ store: db, keywordDir: dir, host, noReview, workspacesOf, tokenizer: async () => tokenizer,
      knownWorkspaces: async () => [job.root], isEnabled: () => true, sessionStore: job.logs, log })
    const initial = newCatchup()
    catchup = initial
    const candidates = (gen: number, ids: readonly string[]) => {
      const status = initial.keywordStatus(gen, ids)
      if (!status.available) return undefined
      const store = db.measured(status.store)
      return { ...status, provider: createKeywordCandidates({ store: () => store, tokenizer: async () => tokenizer }) }
    }
    const dialogue = { candidates, evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, tokenizer: async () => tokenizer, includeTools: () => true, hasBackgroundTimer: () => true }
    const ids = Array.from({ length: job.count }, (_, i) => `s${i}`)
    const ready = (r: Awaited<ReturnType<DialogueCatchup['advance']>>) => {
      if (r.kind === 'unavailable' && r.isBusy && job.mode === 'concurrent') return false
      assert.equal(r.kind, 'ready', '追赶应可用')
      return r.kind === 'ready' && r.status === 'ready' && r.coverage.queued === 0
    }
    if (job.mode === 'concurrent') {
      await new Promise<void>(resolve => {
        process.once('message', () => resolve())
        process.send!('ready')
      })
    }
    let advances = 0, idleAdvances = 0
    const build = async () => {
      let done: boolean
      do {
        const commits = db.commits
        const r = await initial.advance(CATCHUP_BACKGROUND_BUDGET_MS)
        if (job.mode !== 'huge' || db.commits > commits) advances++
        else idleAdvances++
        done = ready(r)
        if (done && r.kind === 'ready') {
          const index = initial.keywordStatus(r.gen, ids)
          assert(index.available, '关键词索引不可用')
          done = index.builtAt !== undefined && !index.lagging
        }
        await yieldLoop()
      } while (!done)
    }
    const values: Record<string, number | string> = {}
    if (job.mode === 'huge') {
      item = '巨大日志建库及前台检索'
      const delays = monitorEventLoopDelay({ resolution: 1 })
      delays.enable()
      const latencies: number[] = []
      let running = true
      const foreground = async () => {
        let planned = performance.now()
        while (running) {
          // 只命中小的当前会话，单独观察后台建库对前台的影响。
          const result = await searchDialogue({ query: 'foregroundprobe' }, context, dialogue)
          assert.equal(result.kind, 'ready')
          latencies.push(performance.now() - planned)
          planned = performance.now() + FOREGROUND_INTERVAL_MS
          await new Promise(resolve => setTimeout(resolve, Math.max(0, planned - performance.now())))
        }
      }
      const start = performance.now()
      const pending = foreground()
      try { await build(); values.hugeBuild = performance.now() - start }
      finally { running = false; await pending; delays.disable() }
      latencies.sort((a, b) => a - b)
      Object.assign(values, { hugeAdvances: advances, hugeIdleAdvances: idleAdvances, hugeLogRead: readMax, hugeRss: process.resourceUsage().maxRSS / 1024,
        hugeForegroundMax: latencies.at(-1)!, hugeForegroundP95: latencies[Math.ceil(latencies.length * .95) - 1], hugeLoopDelayMax: delays.max / 1e6 })
    } else if (job.mode !== 'measure') {
      item = job.mode === 'rebuild' ? '整份重建' : '首次建库'
      const start = performance.now()
      await build()
      const elapsed = performance.now() - start
      if (job.mode === 'rebuild') values.rebuild = elapsed
      else if (job.mode === 'concurrent') Object.assign(values, { superseded: db.superseded, reads })
      else {
        const size = statSync(job.db).size + (statSync(`${job.db}-journal`, { throwIfNoEntry: false })?.size ?? 0)
        values.keywordSize = listKeywordFiles(keywordDir).reduce((sum, f) => sum + statSync(join(keywordDir, f.name)).size, 0) / 1024 ** 2
        Object.assign(values, { build: elapsed, buildAdvances: advances, buildLogRead: readMs, logReadMax: readMax, dbSize: size / 1024 ** 2, buildRss: process.resourceUsage().maxRSS / 1024 })
        // 单独量从已有记录补建的时间，保留首次收录的库供后续重建测量。
        initial.stop()
        catchup = newCatchup(join(job.root, 'backfill'))
        const started = performance.now()
        const built = await catchup.advance(Infinity)
        values.keywordBuild = performance.now() - started
        assert(built.kind === 'ready')
        const index = catchup.keywordStatus(built.gen, ids)
        assert(index.available && index.builtAt !== undefined && !index.lagging)
      }
    } else {
      const before = async (budget: number) => {
        const r = await catchup!.beforeSearch(current, budget, 0)
        assert.equal(r.kind, 'ready')
        return r
      }
      const append = async (extra: number) => {
        for (let i = 0; i < live; i++) {
          const session = job.corpus === 'shaped' ? shapedSessionLog({ sessions: job.count, turns: job.turns }, i, job.turns + extra) : syntheticSessionLog({ sessionId: `s${i}`, turns: job.turns + extra, seed: i + 1 })
          await writeFile(join(job.logs, `s${i}.jsonl`), session.events.map(e => JSON.stringify(e)).join('\n'))
        }
      }
      let start: number
      await before(Infinity)
      const measure = async (key: string, fn: () => Promise<boolean | void>) => {
        item = key
        const samples: number[] = []
        for (let i = 0; i < job.rounds; i++) { const t = performance.now(); const included = await fn(); if (included !== false) samples.push(performance.now() - t) }
        if (samples.length === 0) {
          values[`${key}P50`] = '无成功样本'
          values[`${key}P95`] = '无成功样本'
          return
        }
        samples.sort((a, b) => a - b)
        const middle = Math.floor(samples.length / 2)
        values[`${key}P50`] = samples.length % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2
        values[`${key}P95`] = samples[Math.ceil(samples.length * .95) - 1]
      }
      for (const [key, query] of [['queryAll', 'alpha beta'], ['queryAny', 'alpha absentword']] as const) {
        await measure(key, async () => {
          const result = await searchDialogue({ query }, context, dialogue)
          assert.equal(result.kind, 'ready')
          assert.equal(result.relaxation?.isRelaxed, key === 'queryAny')
        })
      }
      const state = db.state()
      assert(state.status !== 'none')
      const index = catchup.keywordStatus(state.read.gen, ids)
      assert(index.available)
      const scope = { sessions: db.keywordSessions(state.read.gen), speakers: DIALOGUE_SPEAKERS }
      const terms = keywordTerms('alpha beta', tokenizer)
      await measure('counts', async () => {
        index.store.stats(scope)
        for (const term of terms) index.store.search(term.expressions, scope)
      })
      item = '准备记忆'
      const store = new MemoryStore(new FileTable({ root: join(job.root, 'memories'), stats: new InMemoryKvTable() }), undefined, new InMemoryBatchKvTable())
      for (let i = 0; i < 200; i++) await store.put(record({ id: `bench-${i}`, name: `索引配置 ${i}`, summary: 'alpha beta', content: 'alpha beta 缓存 队列', scope: 'workspace', workspacePath: job.root,
        ...(i % 2 === 0 ? { source: { sessionId: `s${i % job.count}`, eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit' as const } } : {}) }))
      values.bothDegraded = 0
      await measure('both', async () => {
        const result = await executeSearch({ query: 'alpha beta', source: 'both' }, { signal: new AbortController().signal } as ToolRunContext,
          { store, host, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), tokenizer: { log }, dialogue, searchSource: () => 'both', memoryQuotes: () => true })
        const included = result.dialogueText?.includes('<past-dialogue>') === true && result.quoteNote === undefined
        if (!included) values.bothDegraded = Number(values.bothDegraded) + 1
        return included
      })
      // 同一会话连续检索时账本的三种状态：空的、给过一部分候选、候选和邻居全给过。每轮换一个会话句柄并先登记好，登记不计入耗时。
      // 候选不足两条时造不出「给过一部分」，这一项记样本不足；原话一路降级的轮不计时，和两者都查一样另数降级次数。
      item = '原话段账本三种状态'
      const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
      assert(retrieval.kind === 'ready')
      const neighbors = [...db.neighborsOf(retrieval.evidence.gen, retrieval.messages, { excludeMessages: retrieval.contextFilter.excludeMessages }).values()]
        .flatMap(n => [n.before, n.after]).filter(segment => segment !== undefined)
      const entries = (segments: ReadonlyArray<{ sessionId: string; seq: number; segment: number; text: string }>) => segments.map(segment => ({ key: segmentKey(segment), text: segment.text }))
      const ledgerStates = {
        ledgerEmpty: { given: [], expected: [true, false] },
        ledgerPartial: retrieval.messages.length < 2 ? undefined
          : { given: entries(retrieval.messages.filter((_, i) => i % 2 === 0).flatMap(message => message.segments)), expected: [true, true] },
        ledgerAll: { given: entries([...retrieval.messages.flatMap(message => message.segments), ...neighbors]), expected: [false, true] },
      }
      const ledger = new FullTextLedger()
      Object.assign(values, { ledgerDegraded: 0, ledgerRounds: 0 })
      for (const [key, state] of Object.entries(ledgerStates)) {
        if (state === undefined) {
          values[`${key}P50`] = '样本不足'
          values[`${key}P95`] = '样本不足'
          continue
        }
        values.ledgerRounds = Number(values.ledgerRounds) + job.rounds
        const handles = Array.from({ length: job.rounds }, () => {
          const handle = { surface: { nodes: [] } }
          ledger.recordSegments(handle, state.given, 0)
          return handle
        })
        await measure(key, async () => {
          const handle = handles.pop()!
          const result = await executeSearch({ query: 'alpha beta', source: 'dialogue' }, { signal: new AbortController().signal } as ToolRunContext,
            { store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), tokenizer: { log }, dialogue, searchSource: () => 'both', fullTextLedger: ledger,
              host: { ...host, contextOf: async () => ({ ...context, session: { ...context.session, ...readsOf(handle) } }) } })
          // 只查原话时，原话一路降级会交回降级说明而不是原话；只有这种轮记为降级，成功的检索都核对形态
          if (result.pathNote !== undefined) {
            values.ledgerDegraded = Number(values.ledgerDegraded) + 1
            return false
          }
          const shape = [result.dialogueText?.includes('<past-dialogue>') === true, result.dialogueText?.includes('在本会话里已经给过全文') === true]
          assert.deepEqual(shape, state.expected, '账本状态应反映在输出里')
        })
      }
      if (job.corpus === 'shaped') {
        const searchDeps = { store, host, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), tokenizer: { log }, dialogue, searchSource: () => 'both' as const, memoryQuotes: () => true }
        const exec = { signal: new AbortController().signal } as ToolRunContext
        // 邻居和分窗的输入另开只读连接取，不计入耗时。
        const records = new DatabaseSync(job.db, { readOnly: true })
        try {
          // 小档只取实际存在的目标；大档按会话、序号稳定取满，准备输入不计入耗时。
          const targets = records.prepare(`SELECT session_id AS sessionId, seq FROM segments
            WHERE gen = ? AND segment = 0 ORDER BY session_id, seq LIMIT 1200`).all(state.read.gen) as Array<{ sessionId: string; seq: number }>
          for (const size of [300, 1200]) {
            const selected = targets.slice(0, size)
            await measure(`neighbors${size}`, async () => { db.neighborsOf(state.read.gen, selected, {}) })
          }
          const longMessages = records.prepare(`SELECT session_id AS sessionId, seq FROM segments
            WHERE gen = ? GROUP BY session_id, seq HAVING COUNT(*) >= 4
            ORDER BY session_id, seq LIMIT 300`).all(state.read.gen) as Array<{ sessionId: string; seq: number }>
          const windowMessages: FusedDialogueMessage[] = longMessages.map((target, rank) => {
            const rows = db.segmentsOf(state.read.gen, target.sessionId, target.seq, target.seq)
            const segments = rows.slice(0, 4).map(row => ({ ...row, matched: [row.text.split(/\s/u)[0]!] }))
            const first = rows[0]!
            const matched = [...new Set(segments.flatMap(segment => segment.matched))]
            return { sessionId: first.sessionId, seq: first.seq, turnSeq: first.turnSeq, at: first.at, speaker: first.speaker,
              tier: 'all', matched, matchedTermCount: matched.length, score: -1, segments, segmentCount: rows.length,
              rank, via: ['original'], isPureSemantic: false, originalMatched: matched }
          })
          if (job.count >= 5_000) {
            assert.equal(targets.length, 1200, '大档应取满邻居目标')
            assert.equal(windowMessages.length, 300, '大档应取满窗口消息')
            assert.equal(windowMessages.reduce((n, message) => n + message.segments.length, 0), 1200, '窗口输入应有四段消息')
          }
          const windowInput = { messages: windowMessages, fillMessages: [], neighbors: db.neighborsOf(state.read.gen, longMessages, {}),
            budgetTokens: Infinity, attachedTurns: new Set<string>(), given: new Set<string>(), alreadyGiven: new Set<string>(),
            costOf: (segment: { text: string }) => estimateTokens(segment.text), maxWindows: DIALOGUE_MAX_WINDOWS }
          await measure('windows', async () => { buildWindows(windowInput) })
          const relaxed = await retrieveDialogue({ query: SHAPED_QUERIES.relaxed }, context, dialogue, createContextFilter(context))
          assert(relaxed.kind === 'ready' && relaxed.relaxation.isRelaxed)
          for (const [kind, query] of Object.entries(SHAPED_QUERIES)) {
            item = `原话查询（${kind}）`
            const samples: number[] = []
            db.phases.clear()
            for (let i = 0; i < job.rounds; i++) {
              db.returned = []
              const t = performance.now()
              await executeSearch({ query, source: 'dialogue' }, exec, searchDeps)
              samples.push(performance.now() - t)
            }
            const { p50, p95 } = percentiles(samples)
            Object.assign(values, { [`${kind}P50`]: p50, [`${kind}P95`]: p95 })
            let inside = 0
            for (const method of PHASE_METHODS) {
              const phase = db.phases.get(method) ?? { calls: 0, ms: 0 }
              const name = method[0]!.toUpperCase() + method.slice(1)
              Object.assign(values, { [`${kind}${name}Calls`]: phase.calls / job.rounds, [`${kind}${name}Ms`]: phase.ms / job.rounds })
              inside += phase.ms
            }
            values[`${kind}OutsideMs`] = (samples.reduce((a, b) => a + b, 0) - inside) / job.rounds
            // 候选统计取最后一轮：同一查询每轮读到的消息相同。
            const hits = db.returned!.flatMap(r => r.docIds)
            Object.assign(values, { [`${kind}Hits`]: hits.length, [`${kind}Messages`]: new Set(hits).size,
              [`${kind}MatchRows`]: db.returned!.reduce((n, r) => n + r.count, 0) })
            db.returned = undefined
          }
        } finally { records.close() }
        item = '压力样例目标消息的名次'
        const layout = pressureLayout({ sessions: job.count, turns: job.turns })
        const target = pressureTargetOf({ sessions: job.count, turns: job.turns })
        const retrieval = await retrieveDialogue({ query: SHAPED_QUERIES.pressure }, context, dialogue, createContextFilter(context))
        assert(retrieval.kind === 'ready')
        const messages = [...new Set(retrieval.messages.map(hit => JSON.stringify([hit.sessionId, hit.seq])))]
        const rank = messages.indexOf(JSON.stringify([target.sessionId, target.seq])) + 1
        assert(rank > 0, '压力样例目标必须进入候选')
        Object.assign(values, { pressureRare: layout.rare, pressureSingle: layout.single, pressureTargetRank: rank })
        // 同一组两者都查，宿主给出已知裁剪阈值：输出经过真实的预算收尾。成功、降级、超时分开数，延迟只算成功的。
        const pruned = { ...searchDeps, host: { ...host, toolResultPrunerOf: () => ({ config: { thresholdChars: BENCH_PRUNER_THRESHOLD_CHARS } }) } }
        Object.assign(values, { bothPrunedOk: 0, bothPrunedDegraded: 0, bothPrunedTimeout: 0 })
        item = '两者都查（带已知裁剪阈值）'
        await measure('bothPruned', async () => {
          const t = performance.now()
          const result = await executeSearch({ query: 'alpha beta', source: 'both' }, exec, pruned)
          const outcome = result.dialogueText?.includes('<past-dialogue>') === true && result.quoteNote === undefined ? 'bothPrunedOk'
            : performance.now() - t >= DIALOGUE_PATH_BUDGET_MS ? 'bothPrunedTimeout' : 'bothPrunedDegraded'
          values[outcome] = Number(values[outcome]) + 1
          return outcome === 'bothPrunedOk'
        })
      }
      item = '换词典后只重算整词列'
      if (tokenizer.degraded) values.wRewrite = BENCH_SKIPPED
      else {
        const dictionary = join(job.root, 'dictionary.txt')
        await writeFile(dictionary, '索引配置 100000 n\n')
        catchup.stop()
        catchup = newCatchup()
        await before(Infinity)
        const changed = await dialogueTokenizer({ log, userDictionaryPath: () => dictionary })
        start = performance.now()
        tokenizer = { ...changed, tokenizerVersion: tokenizer.tokenizerVersion }
        ready(await catchup.advance(Infinity))
        values.wRewrite = performance.now() - start
      }
      item = '增量追赶'
      await before(Infinity)
      await append(FOCUS_NEW_TURNS)
      start = performance.now()
      const incremental = await before(Infinity)
      assert(incremental.kind === 'ready' && incremental.isCaughtUp)
      values.incremental = performance.now() - start
      item = '检索前追赶'
      await before(Infinity)
      await append(FOCUS_NEW_TURNS * 2)
      // 新实例先对账但不追消息，追加日志的耗时不会把对账推入计时窗口。
      catchup.stop()
      catchup = newCatchup()
      await before(0)
      db.measuring = true
      start = performance.now()
      await before(CATCHUP_FOCUS_BUDGET_MS)
      const end = performance.now()
      db.measuring = false
      Object.assign(values, { focus: end - start, focusSessionMax: db.sessionMax, focusTail: end - db.tailStart })
      item = '逐条新增消息'
      await before(Infinity)
      const file = join(job.logs, 's0.jsonl')
      const events = (await readFile(file, 'utf8')).split('\n')
      const samples: number[] = []
      for (let i = 0; i < job.rounds; i++) {
        const seq = events.length
        events.push(JSON.stringify({ seq, time: 1_700_000_000_000 + seq, type: 'turn/start', data: {} }),
          JSON.stringify({ seq: seq + 1, time: 1_700_000_000_001 + seq, type: 'user/message', data: { content: [{ type: 'text', text: 'alpha beta' }], source: { kind: 'user' } } }))
        await writeFile(file, events.join('\n'))
        start = performance.now()
        const added = await before(Infinity)
        samples.push(performance.now() - start)
        assert(added.kind === 'ready' && added.isCaughtUp)
      }
      const { p50, p95 } = percentiles(samples)
      item = '删会话'
      start = performance.now()
      catchup.dropSession(current.sessionId)
      Object.assign(values, { addOneP50: p50, addOneP95: p95, dropSession: performance.now() - start })
    }
    return values
  } catch (error) { throw new Error(`${item}：${String(error)}`) }
  finally { catchup?.stop() }
}

process.once('message', async (job: Job) => {
  try { process.send!(await run(job)) }
  catch (error) { console.error(String(error)); process.exitCode = 1 }
  finally { process.disconnect!() }
})
