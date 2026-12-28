import { memberCopyKey } from '../governance/checkup-plan.ts'
import { parseCopyKey } from '../governance/changeset.ts'
import { isSemanticAdmitted } from '../governance/semantic-scan.ts'
import { GLOBAL_SCOPE_KEY, scopeOfLedger } from '../scope.ts'
import { isCompleteRead, resolveLiveFirst } from '../storage/table.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import { logLine } from '../secrets.ts'
import { MESSAGE_INDEX_MAX_TOKENS, SEGMENT_MAX_TOKENS } from '../search/segments.ts'
import { DialogueStoreUnavailable } from '../storage/dialogue-records.ts'
import type { DialogueRecordStore } from '../storage/dialogue-records.ts'
import type { NoReviewList } from '../storage/no-review.ts'
import { vectorSegmentsOf } from './dialogue-segments.ts'
import { BATCH_SIZE, memoryFingerprint, memoryText, textHash } from './embedding.ts'
import type { VectorLayer } from './lifecycle.ts'
import type { VectorKey, VectorStore } from './store.ts'

// 一拍五秒，四秒后不再发下一批。在途请求仍按单次请求的时限收尾。
const SLICE_MS = 4_000
// 新建和手改文件没有统一通知，每五分钟对账一次，避免每一拍都扫全部目录。
const RECONCILE_MS = 5 * 60_000
// 0.2.2 及以前只给进全文索引的段建向量。开头这么多段一定都进，有这个段号的消息才可能缺后面的段。
const MAYBE_MISSING_SEGMENT = MESSAGE_INDEX_MAX_TOKENS / SEGMENT_MAX_TOKENS

interface DialogueSource {
  store: Pick<DialogueRecordStore, 'state' | 'sessionIds' | 'session' | 'messageSeqsAfter' | 'longMessageSeqs' | 'segmentsOf'>
  noReview: NoReviewList
  isEnabled(): boolean
}

/** 记忆和原话共用宿主拍子、单飞和发批预算。 */
export class VectorBackfill {
  private readonly store: MemoryStore
  private readonly vectors: VectorLayer
  private readonly dialogue: DialogueSource
  private readonly log?: Pick<MemoryLogger, 'warn'>
  // 每五分钟对账一次，链接长期断着、向量一直留着时只记一条日志，恢复之后又断才再记。
  private isHoldLogged = false
  // 同上，按项目记：清单里列得出、按项目读却读成空的。
  private emptyReadLogged = new Set<string>()
  private nextCheckAt = 0
  private source?: AbortSignal
  private isAdvancing = false
  // 跨拍只留副本键，发送前重新读当前文本。
  private readonly queue = new Map<string, Set<string>>()
  // 0.2.2 及以前扫过的长消息，在这个进程里各会话的这份修订补到了哪条。
  private readonly completedThrough = new Map<string, { revision: number; seq: number }>()

  constructor(store: MemoryStore, vectors: VectorLayer, dialogue: DialogueSource, log?: Pick<MemoryLogger, 'warn'>) {
    this.dialogue = dialogue
    this.log = log
    this.store = store
    this.vectors = vectors
  }

  async advance() {
    if (this.isAdvancing) return
    this.isAdvancing = true
    try {
      await this.vectors.runBackfill(async (db, signal) => {
        const start = Date.now()
        if (this.source !== signal || start >= this.nextCheckAt) {
          await this.reconcile(db, signal)
          if (signal.aborted) return
          this.source = signal
          this.nextCheckAt = start + RECONCILE_MS
        }
        const deadline = start + SLICE_MS
        for (const [key, pending] of this.queue) {
          if (signal.aborted || Date.now() >= deadline) return
          const completed = await this.sendScope(key, pending, signal, deadline)
          // 记忆没发成也往下走：原话那边还要撤掉不该留的会话
          if (!completed) break
          this.queue.delete(key)
        }
        if (!this.dialogue.isEnabled() || signal.aborted || Date.now() >= deadline) return
        try {
          await this.advanceDialogue(db, signal, deadline)
        } catch (err) {
          // 和对话库后台推进一样，库忙或损坏只影响这一拍。存储层负责记录故障。
          if (!(err instanceof DialogueStoreUnavailable)) throw err
        }
      })
    } finally {
      this.isAdvancing = false
    }
  }

  private async advanceDialogue(db: VectorStore, signal: AbortSignal, deadline: number) {
    const { store, noReview, isEnabled } = this.dialogue
    const marked = await noReview.sessionIds().catch(() => undefined)
    if (!marked || signal.aborted || !isEnabled()) return
    const state = store.state()
    const gen = state.status === 'none' ? undefined : state.read.gen
    const sessions = new Map<string, number>()
    if (gen !== undefined) for (const sessionId of store.sessionIds(gen)) {
      if (marked.has(sessionId)) continue
      const session = store.session(gen, sessionId)
      if (session && !session.isRemoved) sessions.set(sessionId, session.revision)
    }
    const progress = new Map<string, { maxSeq: number; scanned: number }>()
    for (const row of db.segmentSessions()) {
      if (row.gen !== gen || sessions.get(row.sessionId) !== row.revision) db.removeSegmentSession(row.gen, row.sessionId)
      else progress.set(row.sessionId, row)
    }
    if (gen === undefined) return
    for (const [sessionId, revision] of sessions) {
      const previous = progress.get(sessionId)
      if (previous && !await this.completeLongMessages(db, gen, { sessionId, revision, ...previous }, signal, deadline)) return
      let after = previous?.maxSeq ?? -1
      for (;;) {
        if (Date.now() >= deadline) return
        const seqs = store.messageSeqsAfter(gen, sessionId, after, BATCH_SIZE)
        if (!seqs.length && previous?.scanned && previous.maxSeq === after) break
        const refs = seqs.flatMap(seq => this.referencesOf(gen, sessionId, seq))
        after = seqs.at(-1) ?? after
        const scanned = seqs.length < BATCH_SIZE
        db.appendReferences(gen, sessionId, revision, after, scanned, refs)
        // 照对话库后台推进，每批写完让出一次（会话多而短时也一样），同步工作量按批封顶
        await new Promise(resolve => setImmediate(resolve))
        if (signal.aborted || !isEnabled()) return
        if (scanned) break
      }
    }
    // 只有完整走完会话表（包括最后一批）才允许删孤儿。跨拍续扫在上面提前返回。
    const current = store.state()
    if (current.status === 'none' || current.read.gen !== gen) return
    if (current.status === 'ready') db.removeOrphanSegments()
    await this.sendDialogue(db, gen, signal, deadline)
  }

  private referencesOf(gen: number, sessionId: string, seq: number) {
    return vectorSegmentsOf(this.dialogue.store, gen, sessionId, seq).map(s => ({ seq, segment: s.segment, hash: textHash(s.text) }))
  }

  /** 给已扫过的长消息重写全部引用，会话进度不变；缺向量的段随后照常发送。这一拍该停了交回 false，下一拍从没补的那条接着来。 */
  private async completeLongMessages(db: VectorStore, gen: number, session: { sessionId: string; revision: number; maxSeq: number; scanned: number },
    signal: AbortSignal, deadline: number) {
    const { sessionId, revision, maxSeq, scanned } = session
    const done = this.completedThrough.get(sessionId)
    const after = done?.revision === revision ? done.seq : -1
    if (after >= maxSeq) return true
    for (const seq of this.dialogue.store.longMessageSeqs(gen, sessionId, after, maxSeq, MAYBE_MISSING_SEGMENT)) {
      if (Date.now() >= deadline) return false
      db.appendReferences(gen, sessionId, revision, maxSeq, scanned === 1, this.referencesOf(gen, sessionId, seq))
      this.completedThrough.set(sessionId, { revision, seq })
      await new Promise(resolve => setImmediate(resolve))
      if (signal.aborted || !this.dialogue.isEnabled()) return false
    }
    // 之后的新消息扫到时就是整条收
    this.completedThrough.set(sessionId, { revision, seq: Infinity })
    return true
  }

  private async sendDialogue(db: VectorStore, gen: number, signal: AbortSignal, deadline: number) {
    const { store, noReview, isEnabled } = this.dialogue
    while (!signal.aborted && isEnabled() && Date.now() < deadline) {
      const rows = db.missingSegments(gen, BATCH_SIZE)
      if (!rows.length) return
      const items = []
      // 同一条消息的段挨着，每批只读一次正文。
      const read = new Map<string, ReturnType<typeof vectorSegmentsOf>>()
      for (const row of rows) {
        const key = JSON.stringify([row.sessionId, row.seq])
        let segments = read.get(key)
        if (!segments) read.set(key, segments = vectorSegmentsOf(store, gen, row.sessionId, row.seq))
        const segment = segments.find(s => s.segment === row.segment)
        if (!segment || textHash(segment.text) !== row.hash) {
          // 等上一批回包时会话被移出或重收，连同这份修订已嵌过的段一起撤掉。
          db.removeSegmentSession(gen, row.sessionId)
          return
        }
        items.push({ kind: 'segment' as const, text: segment.text })
      }
      // 每次实际发送（包括拆批和维度协商）都在取得凭据后现读权限。按段哈希去重前的会话都要核对。
      const canSend = async (batch: VectorKey[]) => {
        const hashes = new Set(batch.map(item => item.key))
        const revisions = new Map(rows.filter(row => hashes.has(row.hash)).map(row => [row.sessionId, row.revision]))
        const denied = new Set<string>()
        await Promise.all([...revisions.keys()].map(async id => {
          if (await noReview.isMarkedNoReview(id).catch(() => true)) denied.add(id)
        }))
        if (signal.aborted || !isEnabled()) return false
        const current = store.state()
        for (const [id, revision] of revisions) {
          const session = current.status !== 'none' && current.read.gen === gen ? store.session(gen, id) : undefined
          if (!session || session.isRemoved || session.revision !== revision) denied.add(id)
        }
        for (const id of denied) db.removeSegmentSession(gen, id)
        return !denied.size && Date.now() < deadline
      }
      if (!await this.vectors.embed(items, signal, canSend)) return
    }
  }

  private async readScope(key: string) {
    const read = await this.store.readRaw(scopeOfLedger(key))
    const records = new Map(resolveLiveFirst(read.records).map(l => [memberCopyKey(l.record), l.record]))
    return { records, complete: isCompleteRead(read), listedCount: read.listedCount }
  }

  private async sendScope(key: string, pending: Set<string>, signal: AbortSignal, deadline: number) {
    const { records } = await this.readScope(key)
    if (signal.aborted || Date.now() >= deadline) return
    const items = []
    for (const copyKey of pending) {
      const record = records.get(copyKey)
      if (record && isSemanticAdmitted(record, Date.now())) {
        items.push({ kind: 'memory' as const, copyKey, text: memoryText(record) })
      }
    }
    // 复核不过就结束这一拍，下一拍从仍可用的副本重新组批，已写入的向量不会重发。
    const canSend = async (batch: VectorKey[]) => {
      if (Date.now() >= deadline) return false
      const current = await this.readScope(key)
      const valid = batch.every(item => {
        const record = item.kind === 'memory' && current.records.get(item.copyKey)
        return record && isSemanticAdmitted(record, Date.now()) && memoryFingerprint(record) === item.key
      })
      return valid && Date.now() < deadline
    }
    return this.vectors.embed(items, signal, canSend)
  }

  private async reconcile(db: VectorStore, signal: AbortSignal) {
    this.queue.clear()
    const listing = await this.store.listWorkspaceDirs()
    if (signal.aborted) return
    const scopes = new Set([GLOBAL_SCOPE_KEY, ...listing.entries.map(e => e.workspacePath)])
    const stored = new Map<string, Map<string, string>>()
    for (const { copyKey, fingerprint } of db.memoryFingerprints()) {
      const { scopeKey } = parseCopyKey(copyKey)!
      if (!stored.has(scopeKey)) stored.set(scopeKey, new Map())
      stored.get(scopeKey)!.set(copyKey, fingerprint)
    }
    // 整个项目目录可能已经移除。根目录没看全时，不能据此判定没列出来的项目已经不存在。
    const unlisted = [...stored.keys()].filter(key => !scopes.has(key))
    const isSeen = unlisted.length === 0 || listing.isRootSeen === true
    if (isSeen) for (const key of unlisted) scopes.add(key)
    else if (!this.isHoldLogged) this.log?.warn(`[plastic-memory] 记忆根下有核实不了的目录或链接，清单里没有的 ${unlisted.length} 个项目的向量先留着`)
    this.isHoldLogged = !isSeen
    // 清单里顶层有记忆的项目，按项目读时另认一次目录，那一次没认出来会读成空的
    const hasMemories = new Set(listing.entries.filter(e => e.hasActiveTopLevel).map(e => e.workspacePath))
    const emptyReads = new Set<string>()
    for (const key of scopes) {
      const { records, complete, listedCount } = await this.readScope(key)
      if (signal.aborted) return
      const existing = stored.get(key)
      const pending = new Set<string>()
      for (const [copyKey, record] of records) {
        if (!isSemanticAdmitted(record, Date.now())) continue
        if (existing?.get(copyKey) !== memoryFingerprint(record)) {
          pending.add(copyKey)
        }
        existing?.delete(copyKey)
      }
      if (existing?.size) {
        if (listedCount === 0 && hasMemories.has(key)) {
          emptyReads.add(key)
          if (!this.emptyReadLogged.has(key)) this.log?.warn(`[plastic-memory] ${logLine(key)} 列得出有记忆、这次却一条都没读到，它的向量先留着`)
        } else if (complete) db.removeMemories([...existing.keys()])
      }
      if (pending.size) this.queue.set(key, pending)
    }
    this.emptyReadLogged = emptyReads
  }
}
