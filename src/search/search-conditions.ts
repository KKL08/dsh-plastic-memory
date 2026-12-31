import type { MemoryRecord } from '../record-schema.ts'
import { anchorsOf } from '../record-schema.ts'
import { formatValidity, localDateAt } from '../validity.ts'

/** 可以按谁说的筛。工具结果不在内。 */
export const SEARCH_ROLES = ['user', 'assistant'] as const
export type SearchRole = (typeof SEARCH_ROLES)[number]

/** 时间范围，毫秒：含起点，不含终点。 */
export interface TimeRange { after?: number; before?: number }

/** memory_search 这次给的条件，至少有一项。时间管记忆和原话，role 只管原话。 */
export interface SearchConditions extends TimeRange { role?: SearchRole }

const UNIT_MS = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }
const RELATIVE = /^([1-9]\d*)([hdw])$/
const ABSOLUTE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?(Z|[+-]\d{2}:\d{2})?)?$/

/** 一个时间参数换算成毫秒；认不出或日历上没有的答 undefined。没有时区后缀的按本机时区，只有日期的指当天 0 点。 */
function parseTime(text: string, now: number): number | undefined {
  const relative = RELATIVE.exec(text)
  if (relative) {
    const at = now - Number(relative[1]) * UNIT_MS[relative[2] as keyof typeof UNIT_MS]
    return at > 0 ? at : undefined
  }
  const m = ABSOLUTE.exec(text)
  if (!m) return undefined
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(part => Number(part ?? 0)) as [number, number, number, number, number, number]
  if (h > 23 || mi > 59 || s >= 60) return undefined
  const local = localDateAt(y, mo, d, h, mi)
  if (m[7] === undefined) return local === undefined ? undefined : local + Math.round(s * 1000)
  // 带时区的照它自己的时区算，日期存不存在单独核：Date.parse 会把 2 月 30 日滚成 3 月
  const at = Date.parse(text.replace(' ', 'T'))
  return Number.isNaN(at) || new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d ? undefined : at
}

const TIME_HELP = '可填 2026-12-24、2026-12-24 15:00，或往回算的 24h、7d、2w。'

/** 校验并换算这次给的条件。没给任何条件答 undefined；不合法答给模型看的一句说明。 */
export function parseConditions(args: { after?: string; before?: string; role?: SearchRole; query?: string; id?: string }, now: number): SearchConditions | undefined | string {
  const given = (['after', 'before', 'role'] as const).filter(name => args[name] !== undefined)
  if (given.length === 0) return undefined
  if (args.id !== undefined) return `按 id 查历史时，请去掉 ${given.join('、')}。`
  if ((args.query ?? '').trim() === '') return `${given.join('、')} 要配 query 用，请在 query 里填关键词。`
  const conditions: SearchConditions = {}
  for (const name of ['after', 'before'] as const) {
    const text = args[name]
    if (text === undefined) continue
    const at = parseTime(text.trim(), now)
    if (at === undefined) return `${name} 认不出这个时间。${TIME_HELP}`
    conditions[name] = at
  }
  if (conditions.after !== undefined && conditions.before !== undefined && conditions.after >= conditions.before) return 'after 要早于 before。'
  if (args.role !== undefined) conditions.role = args.role
  return conditions
}

export const hasTime = (range: TimeRange | undefined): range is TimeRange => range?.after !== undefined || range?.before !== undefined

/** 离范围多远：在范围内是 0。 */
function distanceTo({ after = -Infinity, before = Infinity }: TimeRange, at: number): number {
  return at < after ? after - at : at >= before ? at - before + 1 : 0
}

/** 时刻在不在范围里；没有时刻的，给了时间条件就不算。 */
export function isInTime(range: TimeRange, at: number | undefined): boolean {
  return !hasTime(range) || (at !== undefined && distanceTo(range, at) === 0)
}

/** 一条原话符不符合条件。 */
export function matchesConditions(conditions: SearchConditions, message: { at?: number; speaker: string }): boolean {
  return isInTime(conditions, message.at) && (conditions.role === undefined || message.speaker === conditions.role)
}

/** 几个时刻里离范围最近的一个和它的距离，至少要有一个时刻。 */
export function nearestTo(range: TimeRange, times: readonly number[]): { at: number; distance: number } {
  return times.map(at => ({ at, distance: distanceTo(range, at) })).reduce((a, b) => b.distance < a.distance ? b : a)
}

/** 一条记忆记下、更新、再次提到（留有出处的）的时刻：有一个在范围里就算。 */
export function memoryTimes(record: MemoryRecord): number[] {
  return [record.createdAt, record.updatedAt, ...anchorsOf(record).map(anchor => anchor.at)]
}

/** 条件之外同时含全部关键词的原话。没有时刻、没有说话人的一项表示这项条件它符合。 */
export type OutsideMatch = { kind: 'none' } | { kind: 'found'; at?: number; speaker?: SearchRole }

const SPOKEN = { user: '用户说的', assistant: '助手说的' } as const satisfies Record<SearchRole, string>
const exactTime = (ms: number) => formatValidity(ms) + (ms % 60_000 === 0 ? '' : `:${String(new Date(ms).getSeconds()).padStart(2, '0')}`)

/** 结果开头的一行：这次实际用的范围。原话没查时不提 role；什么都没限定时答 undefined。 */
export function conditionsNote(conditions: SearchConditions, isDialogueSearched: boolean): string | undefined {
  const { after, before, role } = conditions
  const time = [after === undefined ? '' : `${exactTime(after)} 起`, before === undefined ? '' : `${exactTime(before)} 前`].filter(Boolean).join('、')
  const parts = [time === '' ? '' : `只看 ${time}的内容`, role === undefined || !isDialogueSearched ? '' : `原话只看${SPOKEN[role]}`].filter(Boolean)
  const note = parts.length === 0 ? '' : `${parts.join('，')}。`
  return note + (role === undefined || isDialogueSearched ? '' : ROLE_UNUSED_NOTE) || undefined
}

/** 这次没查原话，role 没有用上。 */
const ROLE_UNUSED_NOTE = '这次只查了记忆，role 只管原话，没有生效。'
/** 范围内一条都没找到。 */
export const RANGE_NO_HIT = '这个范围内没有找到。'
/** 同上，但当前上下文里有命中。 */
export const RANGE_NO_HIT_BESIDES_CONTEXT = '除了还在当前上下文里的，这个范围内没有找到。'

/** 接在「原样带上 query」后面、「不带 offset」前面：这次带了条件就把它们也列上。 */
export function repeatedConditions(conditions: SearchConditions | undefined): string {
  const given = (['after', 'before', 'role'] as const).filter(name => conditions?.[name] !== undefined)
  return given.length === 0 ? '、' : `、${given.join('、')}，`
}

/**
 * 没有全中时的额外信息：条件之外有没有全中、离得最近的在哪天、哪些条件可以调。只给事实，不说该怎么调。
 * isAdjustable：范围内一条都没找到，又还能再搜。没有可说的答 undefined。
 */
export function outsideHint(conditions: SearchConditions, outside: OutsideMatch | undefined, what: '记忆' | '原话', isEmpty: boolean, isAdjustable: boolean): string | undefined {
  if (outside === undefined || (outside.kind === 'none' && !isEmpty)) return undefined
  const adjustable = ['关键词', hasTime(conditions) ? '时间' : '', what === '原话' && conditions.role !== undefined ? 'role ' : ''].filter(Boolean)
  return `额外小提示，可酌情分析：${outsideFact(conditions, outside, what)}${isEmpty && isAdjustable ? `${adjustable.join('、')}都可以调整。` : ''}`
}

function outsideFact(range: TimeRange, outside: OutsideMatch, what: string): string {
  if (outside.kind === 'none') return `范围外也没有同时含全部关键词的${what}。`
  const { at, speaker } = outside
  if (at === undefined) return `${SPOKEN[speaker!]}里有同时含全部关键词的。`
  const [day] = formatValidity(at).split(' ')
  // 和范围的边界在同一天时，只写日期看不出在哪一侧
  const isBoundaryDay = [range.after, range.before].some(bound => bound !== undefined && formatValidity(bound).startsWith(day!))
  return `范围外有同时含全部关键词的${what}${speaker === undefined ? '' : `，是${SPOKEN[speaker]}`}，离得最近的一条在 ${isBoundaryDay ? formatValidity(at) : day}。`
}
