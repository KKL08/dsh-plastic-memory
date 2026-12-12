import type { CasKvTable } from '../kv-table.ts'
import type { PendingHold } from '../storage/schema.ts'

/**
 * 待处理的搁置：用户在待处理里把一件事先放下，记下当时的样子；样子不变就不再提示，变了记录作废、卡重新出现。
 * 记录存在单独的侧表（storage/sidecar.ts 的 pendingHolds），旧版本看不见它，行为退回现状。
 * 搁置只藏卡、不算进件数，别的都不变：读不出的文件仍算这个范围没读全、照旧扣分，文件里的记忆仍不带入对话。
 * 不清理作废的记录：作废的只是对不上、不起作用。
 */

/** 读不出的文件的搁置身份：一个文件一项，再搁置一次覆盖成新的报错和时间。 */
export function unreadableHoldId(filePath: string): string {
  return `unreadable-hold:${filePath}`
}

/** 这个读不出的文件此刻算已搁置：有它的搁置记录，且记下的报错原文和此刻的一样。 */
export function isUnreadableHeld(holds: readonly PendingHold[], filePath: string, error: string): boolean {
  return holds.some(h => h.kind === 'unreadable-hold' && h.filePath === filePath && h.error === error)
}

/** 搁置表：治理侧只经 KvTable 一类接口读写，不碰文件细节。 */
export class PendingHoldStore {
  private readonly table: CasKvTable<PendingHold>

  constructor(table: CasKvTable<PendingHold>) {
    this.table = table
  }

  async list(): Promise<PendingHold[]> {
    return (await this.table.list()).map(([, h]) => h)
  }

  /** 搁置一个读不出的文件，记下此刻卡上的报错原文。 */
  async holdUnreadable(filePath: string, error: string, now: number): Promise<void> {
    const id = unreadableHoldId(filePath)
    await this.table.put(id, { id, kind: 'unreadable-hold', filePath, error, at: now })
  }
}
