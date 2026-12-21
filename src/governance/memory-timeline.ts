import { anchorsOf, hasStaleFactTime, isLegacyAnchor, isQuoteAnchor } from '../record-schema.ts'
import { maskSecrets } from '../secrets.ts'
import { DREAMS_INITIATOR } from './write-gate.ts'
import type { ContentAsOf, MemoryRecord, SourceAnchor } from '../record-schema.ts'

/**
 * 写出这条当前内容的那次锚：anchorsOf 里最新的一个改动性质不是补证（change 不是 corroborate）的锚；
 * 补证只加锚、不改内容，它的锚不算。没有这样的锚（手建、只有补证锚）返回 undefined。
 */
export function contentAnchorOf(record: Pick<MemoryRecord, 'source' | 'sourceTrail' | 'updatedAt'>): SourceAnchor | undefined {
  return anchorsOf(record).find(anchor => anchor.change !== 'corroborate')
}

/** 用户定下当前内容的时间范围。起点未知时，不能据上限认定更早的说法已过时。 */
export interface SettledTime {
  from?: number
  to: number
  isGui: boolean
}

function contentTime(record: MemoryRecord): SettledTime {
  const change = record.lastChange
  if (change?.asOf) {
    const { from, to, by } = change.asOf
    return { ...(from !== undefined ? { from } : {}), to, isGui: by === 'gui' }
  }
  if (change?.by === 'gui') return { from: change.at, to: change.at, isGui: true }
  const anchor = contentAnchorOf(record)
  if (!anchor || isLegacyAnchor(anchor)) return { to: change?.at ?? record.updatedAt, isGui: false }
  const from = anchor.saidAt ?? anchor.at
  const to = change?.at ?? anchor.saidAt ?? Math.max(anchor.at, record.createdAt)
  return { from, to, isGui: false }
}

/** 用户明说的补证和保留裁决也能定下内容。只补原话出处时，写入处的时间不算。 */
export function settledAt(record: MemoryRecord): SettledTime {
  const time = contentTime(record)
  const advance = (at: number) => {
    time.from = Math.max(time.from ?? at, at)
    time.to = Math.max(time.to, at)
  }
  const anchors = anchorsOf(record)
  for (const [i, a] of anchors.entries()) {
    if (a.change !== 'corroborate' || a.sourceMode !== 'user-explicit') continue
    const next = anchors[i + 1]
    if (!isQuoteAnchor(a) && next && isQuoteAnchor(next)) continue
    advance(a.saidAt ?? a.at)
  }
  for (const at of record.ruledAt ?? []) advance(at)
  return time
}

/** ruledAt 里除最近一次「仍然有效」之外的：点确认时同一刻也写进 lastConfirmedAt，裁决不写。 */
export function rulingsOf(record: Pick<MemoryRecord, 'ruledAt' | 'lastConfirmedAt'>): number[] {
  return (record.ruledAt ?? []).filter(at => at !== record.lastConfirmedAt)
}

/** 能用来比先后的日期。界面和旧梦境改写时，生效时间也可能是旧内容的，一起不用。 */
export function usableDates(record: MemoryRecord): Pick<MemoryRecord, 'factTime' | 'validFrom'> {
  const { lastChange, validFrom, factTime } = record
  if (contentTime(record).isGui || (lastChange?.by === DREAMS_INITIATOR && !lastChange.asOf)) return {}
  return hasStaleFactTime(record) ? { validFrom } : { validFrom, factTime }
}

const minute = (at: number) => new Date(at).toISOString().slice(0, 16) + 'Z'

/** 提示词里的更新时间取内容上限，后台整理的执行时间不参与比较。 */
export function updateInfo(record: MemoryRecord) {
  const { to, isGui } = settledAt(record)
  return { updatedAt: minute(to), ...(isGui ? { updatedBy: '用户在界面里修改' } : {}) }
}

/** 补原因时按时间顺序给出变化记录。最近一次可能只是细化或纠错，另列性质和原因。 */
export function updateHistory(record: MemoryRecord) {
  const mask = (text: string) => maskSecrets(text, { severity: 'suspected' })
  const describe = ({ kind, reason }: { kind: string; reason?: string }) =>
    ({ kind: mask(kind), ...(reason !== undefined ? { reason: mask(reason) } : {}) })
  const changes = (record.changeTrail ?? []).toReversed().map(c => ({
    at: minute(c.at), ...describe(c), ...(c.previous !== undefined ? { previous: mask(c.previous) } : {}),
  }))
  return { ...updateInfo(record), changes, ...(record.lastChange ? { lastChange: describe(record.lastChange) } : {}) }
}

/** 体检行和批次指纹共用同一组时间。只有能确认内容更新过的行才多一个键。 */
export function scanTimes(record: MemoryRecord) {
  const recordedAt = minute(record.createdAt)
  const { from, to } = settledAt(record)
  const updatedAt = minute(to)
  return from !== undefined && updatedAt > recordedAt ? { recordedAt, updatedAt } : { recordedAt }
}

/** 改写继承所有内容来源的时间范围。目标上的裁决另存，撤销后不能留在内容时间里。 */
export function inheritedTime(target: MemoryRecord, basis: Iterable<MemoryRecord>): ContentAsOf {
  const time = settledAt({ ...target, ruledAt: undefined })
  for (const other of basis) {
    const { from, to, isGui } = settledAt(other)
    time.from = time.from === undefined || from === undefined ? undefined : Math.min(time.from, from)
    time.to = Math.max(time.to, to)
    time.isGui ||= isGui
  }
  return asOf(time)
}

/** 将内容时间段写成记忆表头的形状，未知的起点省略。 */
export function asOf({ from, to, isGui }: SettledTime): ContentAsOf {
  return { ...(from !== undefined ? { from } : {}), to, ...(isGui ? { by: 'gui' } : {}) }
}
