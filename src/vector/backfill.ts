import { memberCopyKey } from '../governance/checkup-plan.ts'
import { parseCopyKey } from '../governance/changeset.ts'
import { isSemanticAdmitted } from '../governance/semantic-scan.ts'
import { GLOBAL_SCOPE_KEY, scopeOfLedger } from '../scope.ts'
import { isCompleteRead, isIncompleteNote, resolveLiveFirst } from '../storage/table.ts'
import type { MemoryStore } from '../store.ts'
import { memoryFingerprint, memoryText } from './embedding.ts'
import type { VectorLayer } from './lifecycle.ts'
import type { VectorKey, VectorStore } from './store.ts'

// 一拍五秒，四秒后不再发下一批。在途请求仍按单次请求的时限收尾。
const SLICE_MS = 4_000
// 新建和手改文件没有统一通知，每五分钟对账一次，避免每一拍都扫全部目录。
const RECONCILE_MS = 5 * 60_000

/** 宿主定时推进记忆向量。按作用域分开取舍，同 id 的项目和全局副本都要收录。 */
export class MemoryBackfill {
  private readonly store: MemoryStore
  private readonly vectors: VectorLayer
  private nextCheckAt = 0
  private source?: AbortSignal
  private isAdvancing = false
  // 跨拍只留副本键，发送前重新读当前文本。
  private readonly queue = new Map<string, Set<string>>()

  constructor(store: MemoryStore, vectors: VectorLayer) {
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
          if (!completed) return
          this.queue.delete(key)
        }
      })
    } finally {
      this.isAdvancing = false
    }
  }

  private async readScope(key: string) {
    const read = await this.store.readRaw(scopeOfLedger(key))
    const records = new Map(resolveLiveFirst(read.records).map(l => [memberCopyKey(l.record), l.record]))
    return { records, complete: isCompleteRead(read) }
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
    // 整个项目目录可能已经移除。清单不全时，不能据此判定没列出来的项目已经不存在。
    if (!listing.directoryNotes.some(isIncompleteNote)) for (const key of stored.keys()) scopes.add(key)
    for (const key of scopes) {
      const { records, complete } = await this.readScope(key)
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
      if (existing && complete) db.removeMemories([...existing.keys()])
      if (pending.size) this.queue.set(key, pending)
    }
  }
}
