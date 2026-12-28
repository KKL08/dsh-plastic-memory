import { createHash } from 'node:crypto'
import type { CasKvTable } from '../kv-table.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { PersistedPaths } from '../storage/paths.ts'
import type { PendingHold } from '../storage/schema.ts'
import { scopeKey, scopeOfMemory } from '../scope.ts'
import type { Finding } from './schema.ts'

/**
 * 待处理的搁置：用户在待处理里把一件事先放下，记下当时的样子；样子不变就不再提示，变了记录作废、卡重新出现。
 * 记录存在单独的侧表（storage/sidecar.ts 的 pendingHolds），旧版本看不见它，行为退回现状。
 * - 读不出的文件「暂不处理」：只藏卡、不算进件数，别的都不变：仍算这个范围没读全、照旧扣分，文件里的记忆仍不带入对话。
 * - 密钥「这是误报」：凡是提示的都跟着它走（待处理的卡、评分的红线、memory_health 和 memory_scan 给模型的密钥提示），
 *   遮盖和拦截不看它（注入、检索、模型输出照旧隐藏这一段，卡上照旧不能就地改）。
 * 不清理作废的记录：作废的只是对不上、不起作用。
 * 读不出的文件的路径和报错原文按落盘写法存（见 storage/paths.ts persistedPathsOf），比的时候把此刻的换成落盘写法再比。
 */

/** 读不出的文件的搁置身份（filePath 是落盘写法）：一个文件一项，再搁置一次覆盖成新的报错和时间。 */
export function unreadableHoldId(filePath: string): string {
  return `unreadable-hold:${filePath}`
}

/** 这个读不出的文件此刻算已搁置：有它的搁置记录，且记下的报错原文和此刻的一样。 */
export function isUnreadableHeld(holds: readonly PendingHold[], filePath: string, error: string, paths: PersistedPaths): boolean {
  const stored = { filePath: paths.store(filePath), error: paths.storeText(error) }
  return holds.some(h => h.kind === 'unreadable-hold' && h.filePath === stored.filePath && h.error === stored.error)
}

type SecretSurfaceRecord = Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath' | 'content' | 'name' | 'summary' | 'tags'>

/** 误报的身份：记忆所在的作用域 + id。同 id 在别的作用域另有一份时各算各的，一份记了误报不压住另一份。 */
export function misreportId(r: Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>): string {
  // 密钥发现都来自按作用域读到的记录，项目记忆一定带着项目路径
  return ['secret-misreport', scopeKey(scopeOfMemory(r)!), r.id].join('\n')
}

/** 误报用的指纹：密钥检测读的四处（正文、名称、摘要、标签，同 secrets.ts 的 SECRET_FIELDS），哪一处改了都作废。 */
export function secretFingerprint(r: Pick<MemoryRecord, 'content' | 'name' | 'summary' | 'tags'>): string {
  return createHash('sha1').update(JSON.stringify([r.content, r.name, r.summary, r.tags])).digest('hex')
}

/** 这份记忆此刻算记了误报：有它的误报记录，且指纹和此刻的四处对得上。 */
export function isMisreported(holds: readonly PendingHold[], r: SecretSurfaceRecord): boolean {
  const id = misreportId(r)
  return holds.some(h => h.kind === 'secret-misreport' && h.id === id && h.fingerprint === secretFingerprint(r))
}

/**
 * 剔除记了误报的密钥发现，别的发现原样保留。recordOf 按发现所在作用域的那一份取记录（同 scopeView 的 byId）。
 * 只剔除、不产出「不再提醒」那样的列表：误报没有恢复入口。
 */
export function dropMisreportedSecrets<F extends Pick<Finding, 'type' | 'memoryIds'>>(
  findings: readonly F[], holds: readonly PendingHold[], recordOf: (id: string) => SecretSurfaceRecord | undefined,
): F[] {
  // 密钥发现都来自 recordOf 那份视图里的记录，按 id 一定取得到
  return findings.filter(f => f.type !== 'secret' || !isMisreported(holds, recordOf(f.memoryIds[0]!)!))
}

/** 搁置表：治理侧只经 KvTable 一类接口读写，不碰文件细节。 */
export class PendingHoldStore {
  private readonly table: CasKvTable<PendingHold>
  private readonly paths: PersistedPaths

  /** paths：读不出的文件的路径怎么写（接线层按记忆根给）。 */
  constructor(table: CasKvTable<PendingHold>, paths: PersistedPaths) {
    this.table = table
    this.paths = paths
  }

  async list(): Promise<PendingHold[]> {
    return (await this.table.list()).map(([, h]) => h)
  }

  /** 搁置一个读不出的文件，记下此刻卡上的报错原文。 */
  async holdUnreadable(filePath: string, error: string, now: number): Promise<void> {
    const stored = this.paths.store(filePath)
    const id = unreadableHoldId(stored)
    await this.table.put(id, { id, kind: 'unreadable-hold', filePath: stored, error: this.paths.storeText(error), at: now })
  }

  /** 把这份记忆的密钥记成误报，指纹按它此刻的四处算；再记一次覆盖成新的指纹和时间。 */
  async misreportSecret(r: SecretSurfaceRecord, now: number): Promise<void> {
    const id = misreportId(r)
    await this.table.put(id, { id, kind: 'secret-misreport', memoryId: r.id, fingerprint: secretFingerprint(r), at: now })
  }
}
