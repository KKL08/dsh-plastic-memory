import { isAbsolute } from 'node:path'
import type { CasKvTable, CheckedGet, CheckedGetKvTable, CheckedList, RefreshableClaim, RefreshableClaimKvTable } from '../kv-table.ts'
import { UnreadableEntryError } from '../errors.ts'
import type { CheckupCompletion, CheckupRecord } from '../storage/schema.ts'
import type { ScanCacheEntry } from './schema.ts'
import { scopeCacheKey, type Scope } from '../scope.ts'
import type { ClaimHolder } from '../contract-codes.ts'
import type { RootLock } from '../root-lock.ts'
import type { MemoryLogger } from '../store.ts'
import { autoCheckupRetryAt } from './auto-checkups.ts'
import { checkupKey, type CheckupCause, type CheckupResult, type ModelUnavailableCause } from '../base/shapes.ts'

/**
 * 体检记录表：每个范围一条，记这个范围最近一次做完的体检（完成记录），即「上次体检」。
 * 体检执行器在一次体检全部写完（缓存、账本、提升候选）之后才写它，这是体检的提交点：中途取消或进程退出时不写，下次照常算没查完。
 * 完成记录按开始时间「不回退」：要写的这次开始得比已有记录早，就保留已有的，开始得早、结束得晚的体检盖不掉更新的结果。
 * 表由接线层注入（storage/sidecar.ts 的 checkups），和缓存、忽略表同一种做法。
 *
 * 按范围认领：界面手动体检和自动体检开跑前认领这些范围（认领文件在记录旁边，跨进程互斥），同一个范围同时只体检一次；
 * 「进行中」不存进记录，就是认领还在、没过期。agent 的 memory_scan 不认领，靠完成记录和缓存的「不回退」兜底。
 *
 * 体检核心和执行器写的四类状态（完成记录、续查时间、失败、模型用不了）都经 writeState：在记忆根写锁里先核对这个范围
 * 现在发布的视图不比这次体检新，再写。发布视图也在这把锁里，核对和写入之间插不进更新的发布。
 * 调度器的兜底补记（recordRoundFailure、recordRoundModelUnavailable）不经它，见那两个方法。
 */

/** 写四类状态之前的视图核对（接线层注入）；不给就不核对。 */
export interface CheckupStateGuard {
  /** 体检视图（storage/sidecar.ts 的 scanCache），按范围的视图键读。 */
  views: CheckedGetKvTable<ScanCacheEntry>
  /** 记忆根写锁：视图缓存、体检记录表的写入都在它里面。 */
  lock: Pick<RootLock, 'run'>
  log: MemoryLogger
}

export class CheckupRecordStore {
  private readonly table: CasKvTable<CheckupRecord> & RefreshableClaimKvTable<CheckupRecord> & CheckedGetKvTable<CheckupRecord>
  private readonly guard: CheckupStateGuard | undefined

  constructor(table: CasKvTable<CheckupRecord> & RefreshableClaimKvTable<CheckupRecord> & CheckedGetKvTable<CheckupRecord>, guard?: CheckupStateGuard) {
    this.table = table
    this.guard = guard
  }

  /**
   * 认领这些范围：全部认领到才算，返回各自的认领（持有者要定时刷新，见 gui/checkup-run.ts holdCheckups）；
   * 有一个认领不到就把已认领的立刻放掉，返回那个正在体检的范围。放掉是尽力而为：每个都试（一起试，拿锁超时只等一轮），
   * 放不掉的（写锁被别处占满上限、删不掉文件）不再刷新，60 秒后按残留处理，不把「正在体检」改报成出错。
   * by 写进每个认领：整理主题索引、处理梦境还原时给，体检和梦境不给。
   */
  async claim(scopes: readonly Scope[], by?: ClaimHolder): Promise<{ claims: RefreshableClaim[] } | { busy: Scope }> {
    const claims: RefreshableClaim[] = []
    for (const scope of scopes) {
      const claim = await this.table.claimRefreshable(checkupKey(scope), by)
      if (claim === undefined) {
        await Promise.allSettled(claims.map(held => held.release()))
        return { busy: scope }
      }
      claims.push(claim)
    }
    return { claims }
  }

  /** 这个范围此刻在体检：有体检认领着它，认领没过期。 */
  isInProgress(scope: Scope): Promise<boolean> {
    return this.table.isClaimed(checkupKey(scope))
  }

  /** 这个范围此刻的认领（判定同 isInProgress，没有为 undefined）和认领时写的占用者。 */
  claimOf(scope: Scope): Promise<{ by?: ClaimHolder } | undefined> {
    return this.table.readClaim(checkupKey(scope))
  }

  async list(): Promise<CheckupRecord[]> {
    return (await this.table.list()).map(([, r]) => r)
  }

  /** 同 list，带读没读全；没读全时按键用 getChecked 再问。判断到不到期用这两个：读不出不等于没体检过。 */
  listChecked(): Promise<CheckedList<CheckupRecord>> {
    return this.table.listChecked()
  }

  getChecked(key: string): Promise<CheckedGet<CheckupRecord>> {
    return this.table.getChecked(key)
  }

  /** 失败晚于完成记录所属体检的开始时刻时，按失败重试；没有这类记录或读不出时，不改变原来的到期判断。 */
  async retryAtAfterCompletion(scope: Scope, frequencyDays: number): Promise<number | undefined> {
    const record = await this.table.get(checkupKey(scope))
    if (record?.completed === undefined || record.failure === undefined || record.failure.failedAt <= record.completed.startedAt) return undefined
    return autoCheckupRetryAt(record.failure.count, record.failure.failedAt, frequencyDays)
  }

  /**
   * 提交点：给这些范围各写一条完成记录；已有记录开始得更晚的范围不写。这个范围查完了，自动体检的连续失败和「模型用不了」
   * 一并清掉（手动体检成功后失败计数清零，下次按新的完成记录计时），记录里的其他内容不动；
   * 这次开始之后才记下的失败、开始得更晚的体检记下的状态留着（更新的一次没查完、也没发布，视图核对拦不住它）。
   * continueAt：到了上限停下、还有没查到的，约下次自动体检的时间（见 storage/schema.ts）；没有更新体检约的时间时，替换或清掉旧的。
   */
  async complete(scopes: readonly Scope[], completion: CheckupCompletion, continueAt?: number): Promise<void> {
    for (const scope of scopes) {
      const key = checkupKey(scope)
      await this.writeState(scope, completion.startedAt, 'skip', (cur) => {
        if (cur?.completed !== undefined && cur.completed.startedAt > completion.startedAt) return undefined
        const { failure, modelUnavailable, modelUnavailableStartedAt, continueAt: priorContinueAt, continueStartedAt, ...rest } = cur ?? { id: key }
        return {
          ...rest, id: key, completed: completion,
          ...(failure !== undefined && failure.failedAt > completion.startedAt ? { failure } : {}),
          ...(modelUnavailableStartedAt !== undefined && modelUnavailableStartedAt > completion.startedAt ? { modelUnavailable, modelUnavailableStartedAt } : {}),
          ...(continueStartedAt !== undefined && continueStartedAt > completion.startedAt
            ? { continueAt: priorContinueAt, continueStartedAt }
            : continueAt !== undefined ? { continueAt, continueStartedAt: completion.startedAt } : {}),
        }
      })
    }
  }

  /**
   * 有没命中的批、但一批都没轮到（整次上限被别的范围用完）：不写完成记录，上次的留着；约下次自动体检的时间。
   * startedAt 是这次体检开始的时刻：这个范围已有开始得更晚的完成记录的不记。
   */
  async recordContinue(scope: Scope, continueAt: number, startedAt: number): Promise<void> {
    const key = checkupKey(scope)
    await this.writeState(scope, startedAt, 'skip', cur => (cur?.completed !== undefined && cur.completed.startedAt > startedAt ? undefined : { ...cur, id: key, continueAt, continueStartedAt: startedAt }))
  }

  /**
   * 自动体检这次没做完（模型调用出错、输出解析不了、体检出错）：连续失败次数加一，记下失败时刻（重试时间在生成体检视图时
   * 按当时的有效频率算，用户之后改频率跟着变）；最近一次尝试不再是「模型用不了」。不写完成记录，不重新计时。持有这个范围的认领时调用。
   * startedAt 是这次体检开始的时刻：这个范围已有开始得更晚的完成记录（不参与认领的 agent 体检先做完了），不记。
   */
  async recordFailure(scope: Scope, cause: CheckupCause, failedAt: number, startedAt = failedAt): Promise<void> {
    const key = checkupKey(scope)
    await this.writeState(scope, startedAt, 'write', cur => (cur?.completed !== undefined && cur.completed.startedAt > startedAt ? undefined : withFailure(cur, key, cause, failedAt)))
  }

  /**
   * 自动体检调度一轮检查里没兜住的错误：给出错时正在处理的范围记一次失败，同 recordFailure。不持有认领时调用。
   * since 是这轮检查的开始时间：这个范围之后已有体检做完（完成时间不早于它），或已记过失败（这一轮的体检自己记的），就不记，
   * 免得把刚做完的范围记成失败、把同一次失败记两遍。判定在这条记录的读改写里做。
   */
  async recordRoundFailure(scope: Scope, cause: CheckupCause, failedAt: number, since: number): Promise<void> {
    const key = checkupKey(scope)
    // 不核对视图：since 早于这一轮体检自己发布的视图，核对会把自己挡住
    await this.table.update(key, cur => ((cur?.completed?.completedAt ?? -Infinity) >= since || (cur?.failure?.failedAt ?? -Infinity) >= since
      ? undefined
      : withFailure(cur, key, cause, failedAt)))
  }

  /**
   * 自动体检这次碰上模型用不了（没有默认模型、未登录、缺凭据）：记下原因。不算失败：失败次数和重试时间不动，下一次调度检查再试。
   * since 是这次体检开始的时刻：之后已经有体检做完（完成时间不早于它）的不记，免得给刚查完的范围记上。
   */
  async recordModelUnavailable(scope: Scope, cause: ModelUnavailableCause, since: number): Promise<void> {
    await this.writeState(scope, since, 'write', withModelUnavailable(checkupKey(scope), cause, since))
  }

  /**
   * 调度器一轮检查碰上模型用不了：给这轮读到的到期范围补记，同 recordModelUnavailable（since 是这轮检查的开始时间）。
   */
  async recordRoundModelUnavailable(scope: Scope, cause: ModelUnavailableCause, since: number): Promise<void> {
    // 不核对视图：since 早于这一轮体检自己发布的视图，核对会把自己挡住
    await this.table.update(checkupKey(scope), withModelUnavailable(checkupKey(scope), cause, since))
  }

  /**
   * 界面手动体检、自动体检结束时记下最近一次结果（键 → 结果，见 gui/views.ts checkupResults），换掉这个键上一次的结果，
   * 记录里的其他内容不动。键 all 的那条只有结果：没有完成记录、不参与到期、没有失败计数。持有这些范围的认领时调用。
   * 有一个键读不出时别的键照记，记完再抛。
   */
  async recordResults(results: ReadonlyArray<{ key: string; result: CheckupResult }>): Promise<void> {
    let unreadable: UnreadableEntryError | undefined
    for (const { key, result } of results) {
      try {
        await this.table.update(key, cur => ({ ...cur, id: key, lastResult: result }))
      } catch (err) {
        if (!(err instanceof UnreadableEntryError)) throw err
        unreadable ??= err
      }
    }
    if (unreadable !== undefined) throw unreadable
  }

  /** 这个范围整理了一次索引：记下做完的时刻，记录里的其他内容不动。持有这个范围的认领时调用。 */
  async recordOrganized(scope: Scope, at: number): Promise<void> {
    const key = checkupKey(scope)
    await this.table.update(key, cur => ({ ...cur, id: key, organizedAt: at }))
  }

  /**
   * 体检之后生成处理建议的用量补记到那次体检的最近一次结果上：这个键的最近一次结果仍是 checkupId 那次才加，
   * 已被之后的体检换掉的不动。宿主一次都没报过用量的结果从这次的数开始记。
   */
  async addUsage(key: string, checkupId: string, tokens: number): Promise<void> {
    await this.table.update(key, (cur) => {
      const result = cur?.lastResult
      if (cur === undefined || result?.checkupId !== checkupId) return undefined
      return { ...cur, lastResult: { ...result, usageTokens: (result.usageTokens ?? 0) + tokens } }
    })
  }

  /** 清掉真正删掉的项目的记录（视图生成时调用，isGone 判断哪些项目不在了）；全局、all 等不是项目的键不动。 */
  async removeMissingWorkspaces(isGone: (workspacePath: string) => Promise<boolean>): Promise<void> {
    for (const r of await this.list()) {
      if (isAbsolute(r.id) && await isGone(r.id)) await this.table.delete(r.id)
    }
  }

  /**
   * 体检核心和执行器写四类状态的入口：在记忆根写锁里读这个范围现在发布的视图，比 startedAt（这次体检开始的时刻）新就不写，
   * 再在同一段里读改写这条记录。视图读不出时记一条日志，whenUnreadable 定写不写：完成记录、续查时间不写（证明不了这次是最新的），
   * 失败、模型用不了照写（多记一次最坏只是多退避一次）。
   */
  private async writeState(scope: Scope, startedAt: number, whenUnreadable: 'skip' | 'write', fn: (current: CheckupRecord | undefined) => CheckupRecord | undefined): Promise<void> {
    const key = checkupKey(scope)
    const guard = this.guard
    if (guard === undefined) {
      await this.table.update(key, fn)
      return
    }
    await guard.lock.run(async () => {
      const view = await guard.views.getChecked(scopeCacheKey(scope))
      if (!view.isReadable) {
        guard.log.warn(`[plastic-memory] 读不出 ${key} 的体检视图，${whenUnreadable === 'skip' ? '这次体检的完成记录、续查时间不记' : '照记这次体检的失败、模型用不了'}，下次体检照常`)
        if (whenUnreadable === 'skip') return
      } else if (view.value !== undefined && view.value.scannedAt > startedAt) return
      await this.table.update(key, fn)
    })
  }
}

/**
 * 一个范围的上次体检：完成记录的完成时间；还没有完成记录（升级前体检过）时暂取内容检查缓存的时间；都没有为 null。
 * 兜底只认升级前的旧缓存：新执行器写的缓存（isTrackedByCheckups）在提交点之前就写了，被中断的体检会留下它。
 */
export function lastCheckupAt(record: CheckupRecord | undefined, cached: Pick<ScanCacheEntry, 'scannedAt' | 'isTrackedByCheckups'> | undefined): number | null {
  const fallback = cached !== undefined && cached.isTrackedByCheckups !== true ? cached.scannedAt : null
  return record?.completed?.completedAt ?? fallback
}

/**
 * 记「模型用不了」的读改写：since 之后这个范围已有体检做完（完成时间不早于它）就不记。
 * 开始时刻取已记下的和 since 里较晚的那个：调度轮次补记时 since 是这一轮的开始，不把体检自己记下的更晚时刻改小。
 */
function withModelUnavailable(key: string, cause: ModelUnavailableCause, since: number): (cur: CheckupRecord | undefined) => CheckupRecord | undefined {
  return cur => (cur?.completed !== undefined && cur.completed.completedAt >= since
    ? undefined
    : { ...cur, id: key, modelUnavailable: cause, modelUnavailableStartedAt: Math.max(since, cur?.modelUnavailableStartedAt ?? since) })
}

/** 记一次失败之后的记录：连续失败次数加一，最近一次尝试不再是「模型用不了」。 */
function withFailure(cur: CheckupRecord | undefined, key: string, cause: CheckupCause, failedAt: number): CheckupRecord {
  const { modelUnavailable: _modelUnavailable, modelUnavailableStartedAt: _modelUnavailableStartedAt, ...rest } = cur ?? { id: key }
  return { ...rest, id: key, failure: { count: (cur?.failure?.count ?? 0) + 1, failedAt, cause } }
}
