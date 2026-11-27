/** 一天的毫秒数：保留天数、全留期、疏化间隔都按它折算。 */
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

/** 历史保留的三种模式：all 全部保留；thinned 全留期之后按间隔疏化；recent 只留最近若干版。 */
export const HISTORY_RETENTION_MODES = ['all', 'thinned', 'recent'] as const
export type HistoryRetentionMode = (typeof HISTORY_RETENTION_MODES)[number]

/**
 * history.* 配置项的缺省值：缺省疏化；全留期两周（和保留天数的缺省一致，近期的改动都能逐版回看）；
 * 全留期之后每周留一版；recent 模式留 20 版。都是暂定值，配置文件可改。
 */
export const HISTORY_RETENTION_DEFAULTS = {
  retention: 'thinned',
  keepAllDays: 14,
  thinEveryDays: 7,
  keepRecent: 20,
} as const satisfies { retention: HistoryRetentionMode; keepAllDays: number; thinEveryDays: number; keepRecent: number }

/** 配置文件里读到的 history.* 原值（用户可手改，任何值都可能出现）。 */
export interface RawHistoryRetention {
  retention: unknown
  keepAllDays: unknown
  thinEveryDays: unknown
  keepRecent: unknown
}

/** 校验过的历史保留规则：每种模式只带它用得到的数。 */
export type HistoryRetention =
  | { mode: 'all' }
  | { mode: 'thinned'; keepAllDays: number; thinEveryDays: number }
  | { mode: 'recent'; keepRecent: number }

export type HistoryRetentionResolution =
  | { ok: true; retention: HistoryRetention }
  | { ok: false; problem: string }

const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
const isMode = (value: unknown): value is HistoryRetentionMode => (HISTORY_RETENTION_MODES as readonly unknown[]).includes(value)
const unusable = (key: string, value: unknown): HistoryRetentionResolution =>
  ({ ok: false, problem: `[plastic-memory] history.${key} 的值（${String(value)}）不能用，这次不疏化历史版本` })

/**
 * 校验 history.* 原值。疏化会删文件，坏值按「读不出」处理：不退回缺省，返回 ok: false 和一句说明，调用方这次不疏化、记一条 warn。
 * 只校验所选模式用得到的项（用不到的项写坏了不挡疏化）：
 *  - retention 不是三种模式之一（含不是字符串）→ 不能用；
 *  - thinned：keepAllDays、thinEveryDays 都要是有限的正数（小数天照用）；
 *  - recent：keepRecent 要是不小于 1 的整数；
 *  - all：不看其余三项。
 */
export function resolveHistoryRetention(raw: RawHistoryRetention): HistoryRetentionResolution {
  const { retention: mode, keepAllDays, thinEveryDays, keepRecent } = raw
  if (!isMode(mode)) return unusable('retention', mode)
  if (mode === 'all') return { ok: true, retention: { mode } }
  if (mode === 'recent') {
    return Number.isInteger(keepRecent) && (keepRecent as number) >= 1 ? { ok: true, retention: { mode, keepRecent: keepRecent as number } } : unusable('keepRecent', keepRecent)
  }
  if (!isPositive(keepAllDays)) return unusable('keepAllDays', keepAllDays)
  if (!isPositive(thinEveryDays)) return unusable('thinEveryDays', thinEveryDays)
  return { ok: true, retention: { mode, keepAllDays, thinEveryDays } }
}

/** 疏化时一条记忆自己的一个历史版本（并进来的版本不在其中）。 */
export interface ThinCandidate {
  versionId: string
  /** 版本文件里的 versionEndedAt（毫秒）。 */
  endedAt: number
  /** 这一版被某条记忆引用为前提（前提里记的摘要等于这一版的内容摘要）。 */
  isPremise: boolean
}

/** 先后的口径：endedAt 小的在前，相同时 versionId 小的在前（同 storage/history.ts 的 byVersionEnd；叶子不 import storage）。 */
const byEnd = (a: ThinCandidate, b: ThinCandidate) => a.endedAt - b.endedAt || (a.versionId < b.versionId ? -1 : 1)

/**
 * 按保留规则算出这条记忆这次要删掉的历史版本 id，按先后从早到晚排。只从 candidates 里挑，纯函数。
 *  - all：一版都不删。
 *  - thinned：留下 ①第一版（最早的那版，含补回的版本）②被引用为前提的 ③endedAt ≥ now − keepAllDays 天的（全留期内）
 *    ④每个间隔里最新的那版：间隔号 = floor(endedAt / (thinEveryDays 天))，按固定原点分，不随 now 滑动，连续几次疏化结果稳定；
 *    「最新」在这个间隔的全部候选里比（含全留期内的），所以全留期边界所在的那个间隔里，较早的版本会被删掉。其余删掉。
 *  - recent：留下最新的 keepRecent 版，加上被引用为前提的（不占名额）；第一版不特殊保留。其余删掉。
 * 同一组候选、同一个 now 再算一次，结果不变；先在 t1 疏化、再在 t2 ≥ t1 疏化剩下的，等于直接在 t2 疏化一次。
 */
export function versionsToThin(candidates: readonly ThinCandidate[], retention: HistoryRetention, now: number): string[] {
  if (retention.mode === 'all') return []
  const sorted = [...candidates].sort(byEnd)
  const kept = new Set(sorted.filter(c => c.isPremise))
  if (retention.mode === 'recent') {
    for (const c of sorted.slice(-retention.keepRecent)) kept.add(c)
  } else {
    if (sorted[0] !== undefined) kept.add(sorted[0])
    const keepAllFrom = now - retention.keepAllDays * DAY_MS
    const intervalMs = retention.thinEveryDays * DAY_MS
    const newestOfInterval = new Map<number, ThinCandidate>()
    for (const c of sorted) {
      if (c.endedAt >= keepAllFrom) kept.add(c)
      newestOfInterval.set(Math.floor(c.endedAt / intervalMs), c)
    }
    for (const c of newestOfInterval.values()) kept.add(c)
  }
  return sorted.filter(c => !kept.has(c)).map(c => c.versionId)
}

/** 保留期在文案里写的天数：毫秒折算成天，配置写了小数天就照小数显示。 */
export function retentionDays(ms: number): number {
  return ms / DAY_MS
}
