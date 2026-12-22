import type { ClaimHolder } from '../../src/contract-codes.ts'
import type { BatchKvTable, CasKvTable, CheckedGetKvTable, CheckedListKvTable, ClaimKvTable, RefreshableClaimKvTable } from '../../src/kv-table.ts'

/** 内存 KV：侧表与治理各表的测试替身，不进发布包。认领只在本进程内排他。 */
export class InMemoryKvTable<T> implements ClaimKvTable<T>, CasKvTable<T>, RefreshableClaimKvTable<T>, CheckedListKvTable<T>, CheckedGetKvTable<T> {
  /** 测试用：置成 false 模拟有条目读不出。 */
  isComplete = true
  /** 测试用：这些键的条目在却读不出（同文件侧表里坏掉的文件：get 读不到，getChecked 报读不出，列表跳过它、标没读全）。 */
  unreadable = new Set<string>()
  async listChecked() { return { entries: await this.list(), isComplete: this.isComplete && ![...this.unreadable].some(k => this.map.has(k)) } }
  protected map = new Map<string, T>()
  private claimed = new Map<string, { by?: ClaimHolder }>()
  async get(key: string) { return this.unreadable.has(key) ? undefined : this.map.get(key) }
  async getChecked(key: string) { return this.unreadable.has(key) && this.map.has(key) ? { value: undefined, isReadable: false } : { value: this.map.get(key), isReadable: true } }
  async list() { return [...this.map.entries()].filter(([k]) => !this.unreadable.has(k)) }
  async put(key: string, value: T) { this.map.set(key, value) }
  async delete(key: string) { return this.map.delete(key) }
  async deleteIf(key: string, isStill: (current: T) => boolean) {
    const cur = this.map.get(key)
    return cur !== undefined && isStill(cur) && this.map.delete(key)
  }
  async update(key: string, fn: (current: T | undefined) => T | undefined) {
    const next = fn(this.map.get(key))
    if (next === undefined) return false
    this.map.set(key, next)
    return true
  }
  async claim(key: string) {
    return (await this.claimRefreshable(key))?.release
  }
  async claimRefreshable(key: string, by?: ClaimHolder) {
    if (this.claimed.has(key)) return undefined
    const token = by === undefined ? {} : { by }
    this.claimed.set(key, token)
    return {
      refresh: async () => this.claimed.get(key) === token,
      release: async () => { if (this.claimed.get(key) === token) this.claimed.delete(key) },
    }
  }
  async isClaimed(key: string) { return this.claimed.has(key) }
  async readClaim(key: string) { return this.claimed.get(key) }
  private readonly revisions = new WeakMap<object, number>()
  private lastRevision = 0
  /** 版本标记：写入都换成新对象，按对象认版本（同一个对象就地改不算变）。 */
  async revision(key: string) {
    const value = this.map.get(key)
    if (value === undefined) return undefined
    if (typeof value !== 'object' || value === null) return `v:${String(value)}`
    let n = this.revisions.get(value)
    if (n === undefined) this.revisions.set(value, n = ++this.lastRevision)
    return String(n)
  }
}

export class InMemoryBatchKvTable<T> extends InMemoryKvTable<T> implements BatchKvTable<T> {
  async putMany(entries: ReadonlyArray<[string, T]>) { for (const [key, value] of entries) await super.put(key, value) }
  /** 同文件实现：整段读改写中间不让出，并发的两次不会交错。 */
  async mergeMany(ids: readonly string[], fn: (current: T | undefined, key: string) => T) {
    for (const id of ids) this.map.set(id, fn(this.map.get(id), id))
  }
}
