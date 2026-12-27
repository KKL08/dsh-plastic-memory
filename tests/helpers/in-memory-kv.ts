import type { ClaimHolder } from '../../src/contract-codes.ts'
import type { BatchKvTable, CasKvTable, CheckedGet, CheckedGetKvTable, CheckedList, ClaimKvTable, RefreshableClaimKvTable } from '../../src/kv-table.ts'

/** 造带完整性标记的读取结果，只给手写的测试表用；产品代码只能从表里读到。 */
export const checkedList = <T>(read: Pick<CheckedList<T>, 'entries' | 'isComplete'> & { unread?: string[] }) => ({ unread: [] as string[], ...read }) as CheckedList<T>
export const checkedGet = <T>(read: { value: T | undefined; isReadable: true } | { value: undefined; isReadable: false; reason: 'read-failed' | 'corrupt' }) => read as CheckedGet<T>

/** 内存 KV：侧表与治理各表的测试替身，不进发布包。认领只在本进程内排他。 */
export class InMemoryKvTable<T> implements ClaimKvTable<T>, CasKvTable<T>, RefreshableClaimKvTable<T>, CheckedGetKvTable<T> {
  /** 测试用：置成 false 模拟有条目读不出。 */
  isComplete = true
  /**
   * 测试用：这些键的文件在、内容却解析不了，和文件侧表一致：get 读不到，getChecked 报读不出，列表跳过它、标没读全；
   * update 把 undefined 交给回调（回调给了值就盖掉原来那份），deleteIf 不删。标记一直在，盖写之后也还读不出，由测试去掉。
   * 不模拟文件一时读取失败（EIO 这类）：那种要用真实侧表加 failRead。梦境记录表（dreams）的文件实现解析不了时 update 也抛错，这里没有那种表。
   */
  unreadable = new Set<string>()
  async listChecked() {
    const unread = [...this.unreadable].filter(k => this.map.has(k)).map(k => `${k}.json`)
    return checkedList({ entries: await this.list(), isComplete: this.isComplete && unread.length === 0, unread })
  }
  protected map = new Map<string, T>()
  private claimed = new Map<string, { by?: ClaimHolder }>()
  /** 读得到的现状：读不出的当没有。 */
  private readable(key: string) { return this.unreadable.has(key) ? undefined : this.map.get(key) }
  async get(key: string) { return this.readable(key) }
  async getChecked(key: string) {
    return checkedGet<T>(this.unreadable.has(key) && this.map.has(key) ? { value: undefined, isReadable: false, reason: 'corrupt' } : { value: this.map.get(key), isReadable: true })
  }
  async list() { return [...this.map.entries()].filter(([k]) => !this.unreadable.has(k)) }
  async put(key: string, value: T) { this.map.set(key, value) }
  async delete(key: string) { return this.map.delete(key) }
  async deleteIf(key: string, isStill: (current: T) => boolean) {
    const cur = this.readable(key)
    return cur !== undefined && isStill(cur) && this.map.delete(key)
  }
  async update(key: string, fn: (current: T | undefined) => T | undefined) {
    const next = fn(this.readable(key))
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
  /**
   * 同文件实现：整段读改写中间不让出，并发的两次不会交错；整份重写时读不出的行不带过去，写回之后就没了。
   * 先在副本上算完再换上：回调抛错时整张表原样不动。
   */
  async mergeMany(ids: readonly string[], fn: (current: T | undefined, key: string) => T) {
    if (ids.length === 0) return
    const next = new Map([...this.map].filter(([key]) => !this.unreadable.has(key)))
    for (const id of ids) next.set(id, fn(next.get(id), id))
    this.map = next
  }
}
