/** 一天的毫秒数：保留天数、历史版本的保留期都按它折算。 */
export const DAY_MS = 86_400_000

/**
 * 配置项 retention.days 的缺省值，也是 0.2.0 写死的保留天数：软删清扫和改前快照过期共用这一个天数。
 * 0.2.0 和新版本共用记忆根时，0.2.0 那一侧始终按它清。
 */
export const RETENTION_DAYS_DEFAULT = 14

/**
 * 缺省保留期（毫秒）。软删记录清扫窗口与快照保留窗口必须一致：快照恢复语义依赖被删记录仍落在保留窗口内，
 * 任一先过期都会让 memory_forget 的撤销落空。运行时的值来自配置（retentionMsReader），这个常量只是缺省。
 */
export const RETENTION_MS = RETENTION_DAYS_DEFAULT * DAY_MS

/** 配置的保留天数折算出的保留期。problem：配置值不能用、已按缺省天数算时给出的说明。 */
export interface ResolvedRetention {
  ms: number
  problem?: string
}

/**
 * 配置项 retention.days → 保留期（毫秒）。是有限的数、且不小于 1 时按它折算（小数天照算）；
 * 其余（0、负数、NaN、无穷、不是数）按缺省天数，并带 problem。配置 schema 已限正整数，这里是运行时再查一次：
 * 手写的 0 会把最近删除和撤销快照当场清空。
 */
export function resolveRetentionMs(days: unknown): ResolvedRetention {
  if (typeof days === 'number' && Number.isFinite(days) && days >= 1) return { ms: days * DAY_MS }
  return { ms: RETENTION_MS, problem: `[plastic-memory] retention.days 的值（${String(days)}）不能用，按 ${RETENTION_DAYS_DEFAULT} 天算` }
}

/**
 * 保留期的读取器：每次调用现读配置（readDays），按 resolveRetentionMs 折算。坏值按缺省天数算，
 * 同一个坏值只记一次 warn（每次清扫、视图、工具结果都会读它），换成别的坏值再记。
 */
export function retentionMsReader(readDays: () => unknown, warn: (message: string) => void): () => number {
  let warned: { value: unknown } | undefined
  return () => {
    const days = readDays()
    const resolved = resolveRetentionMs(days)
    if (resolved.problem === undefined) warned = undefined
    else if (warned === undefined || !Object.is(warned.value, days)) {
      warned = { value: days }
      warn(resolved.problem)
    }
    return resolved.ms
  }
}

/**
 * history.* 配置项的缺省值：默认全部保留，不自动清理；打开清理时保留期两周（和保留天数的缺省一致，近期的改动都能逐版回看）。
 * 保留期是暂定值，配置文件可改。
 */
export const HISTORY_RETENTION_DEFAULTS = {
  cleanupOldVersions: false,
  keepAllDays: 14,
} as const satisfies { cleanupOldVersions: boolean; keepAllDays: number }

/** 配置文件里读到的 history.* 原值：开关由配置 schema 限成布尔；天数用户可手改，任何值都可能出现。 */
export interface RawHistoryRetention {
  cleanupOldVersions: boolean
  keepAllDays: unknown
}

/** 校验过的历史保留规则：keep-all 一版都不删；cleanup 删掉超过 keepAllDays 天的版本。 */
export type HistoryRetention =
  | { mode: 'keep-all' }
  | { mode: 'cleanup'; keepAllDays: number }

export type HistoryRetentionResolution =
  | { ok: true; retention: HistoryRetention }
  | { ok: false; problem: string }

/**
 * 校验 history.* 原值。开关关着时不看天数，一律全部保留。开关打开时天数要是有限的正数（小数天照用）；
 * 清理会删文件，坏的天数按「读不出」处理：不退回缺省，返回 ok: false 和一句说明，调用方这次不清理、记一条 warn。
 */
export function resolveHistoryRetention(raw: RawHistoryRetention): HistoryRetentionResolution {
  if (!raw.cleanupOldVersions) return { ok: true, retention: { mode: 'keep-all' } }
  const { keepAllDays } = raw
  if (typeof keepAllDays === 'number' && Number.isFinite(keepAllDays) && keepAllDays > 0) return { ok: true, retention: { mode: 'cleanup', keepAllDays } }
  return { ok: false, problem: `[plastic-memory] history.keepAllDays 的值（${String(keepAllDays)}）不能用，这次不清理历史版本` }
}

/** 清理时一条记忆自己的一个历史版本（并进来的版本不在其中）。 */
export interface ThinCandidate {
  versionId: string
  /** 版本文件里的 versionEndedAt（毫秒）。 */
  endedAt: number
  /**
   * 这一版写下的时间（毫秒）：版本 writes 里最晚的 at；没有 writes 的为 undefined。
   * 梦境从旧对话补回的版本结束时间是当时对话的时间，只按结束时间算会刚补回来就被清掉，所以年龄取两者里较晚的。
   */
  writtenAt: number | undefined
  /** 这一版被某条记忆引用为前提（前提里记的摘要等于这一版的内容摘要）。 */
  isPremise: boolean
}

/** 先后的口径：endedAt 小的在前，相同时 versionId 小的在前（同 storage/history.ts 的 byVersionEnd；叶子不 import storage）。 */
const byEnd = (a: ThinCandidate, b: ThinCandidate) => a.endedAt - b.endedAt || (a.versionId < b.versionId ? -1 : 1)

/**
 * 按保留规则算出这条记忆这次要删掉的历史版本 id，按先后从早到晚排。只从 candidates 里挑，纯函数。
 *  - keep-all：一版都不删。
 *  - cleanup：删掉不是前提、结束时间和写下时间里较晚的那个早于 now − keepAllDays 天的版本；恰好在边界上的留下。
 * 同一组候选、同一个 now 再算一次，结果不变；先在 t1 清理、再在 t2 ≥ t1 清理剩下的，等于直接在 t2 清理一次。
 */
export function versionsToThin(candidates: readonly ThinCandidate[], retention: HistoryRetention, now: number): string[] {
  if (retention.mode === 'keep-all') return []
  const keepFrom = now - retention.keepAllDays * DAY_MS
  return [...candidates].sort(byEnd)
    .filter(c => !c.isPremise && Math.max(c.endedAt, c.writtenAt ?? c.endedAt) < keepFrom)
    .map(c => c.versionId)
}

/** 保留期在文案里写的天数：毫秒折算成天，配置写了小数天就照小数显示。 */
export function retentionDays(ms: number): number {
  return ms / DAY_MS
}

/** 梦境跑完的会话怎么留（brewingDreams.sessionRetention）：跑完就归档、只留最近几场、全部保留。 */
export const DREAM_SESSION_RETENTIONS = ['archive', 'recent', 'all'] as const
export type DreamSessionRetention = (typeof DREAM_SESSION_RETENTIONS)[number]
/** 只留最近几场时默认留几场（brewingDreams.keepSessions）。 */
export const DREAM_SESSIONS_KEPT = 5
/** 最多留几场，填得更大也按它。 */
export const DREAM_SESSIONS_KEPT_MAX = 100

/** 配置原值 → 实际用的：不认识的留法按只留最近几场，不是正整数的场数按默认；badKeys 是用了默认值的键。 */
export function resolveDreamSessionRetention(mode: unknown, kept: unknown): { mode: DreamSessionRetention; kept: number; badKeys: string[] } {
  const known = DREAM_SESSION_RETENTIONS.find(value => value === mode)
  const isCount = Number.isInteger(kept) && (kept as number) > 0
  return {
    mode: known ?? 'recent', kept: isCount ? Math.min(kept as number, DREAM_SESSIONS_KEPT_MAX) : DREAM_SESSIONS_KEPT,
    badKeys: [...(known ? [] : ['sessionRetention']), ...(isCount ? [] : ['keepSessions'])],
  }
}
