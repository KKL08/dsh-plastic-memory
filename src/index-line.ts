import { anchorsOf, isPendingDelegated, type ChangeTrailEntry, type MemoryRecord, type PriorStateEntry } from './record-schema.ts'
import { isUserInitiator } from './session-log.ts'
import { injectionText } from './text.ts'
import { formatValidity } from './validity.ts'

/** 低置信（模型推断）标注，索引行 / 快照 / search 结果共用同一份文案。 */
export const INFERENCE_NOTE = '（模型推断，未经确认）'

/** 待确认标注：子 agent 写入、还没有主会话或用户升档。 */
export const DELEGATED_PENDING_NOTE = '（子 agent 写入，未确认）'

/** 两种标注只出一个：待确认 → 模型推断。 */
export function sourceNote(r: MemoryRecord): string {
  // 待确认压过推断：子 agent 的推断本来就未确认，一条标注说清楚是谁写的、还没确认
  if (isPendingDelegated(r)) return DELEGATED_PENDING_NOTE
  // 判据是 sourceMode 而非 confidence：任何来源都可被下调，user-explicit 存 0.7 会被阈值误标
  // 无 source = 手编/无出处：不带推断标注
  return r.source?.sourceMode === 'agent-inferred' ? INFERENCE_NOTE : ''
}

/** 无人值守标注：内容是在不是用户本人开的轮里写下的（定时任务、别的 agent）。 */
export const UNATTENDED_NOTE = '（无人值守时写入）'

/**
 * 注入侧的无人值守标注：看最近一次写下内容的锚（补证不改内容，不算）。
 * 没记发起方的锚（旧版本写的、宿主给不出的）不标：说不清的不当成无人值守。
 * 别人开的轮里用户本人插话明说的也不标（用户在子 agent 干活途中发话）。
 */
export function unattendedNote(r: MemoryRecord): string {
  const written = anchorsOf(r).find(a => a.change !== 'corroborate')
  if (written?.sourceMode === 'user-explicit' && written.evidence?.user === true) return ''
  const initiator = written?.initiator
  return initiator !== undefined && !isUserInitiator(initiator) ? UNATTENDED_NOTE : ''
}

/** 用户或模型写的文字进注入前的处理（定义在 text.ts，主题索引认显示名也用它）。 */
export { injectionText }

/**
 * 最近一次变化的那一句（检索头行和注入的必读全文共用），没有可展示的最近变化时 undefined。
 * 只看变化记录最前一条，且它的时刻要等于状态起点：意思是「现在这个状态就是从这次变化开始的」。之后的细化、纠错、补证不动状态起点，照常展示；
 * 状态起点被别的写入挪过（旧版本做过状态变化、强制覆盖恢复）就对不上，这时记录里的不是最新的那次，不展示。
 * 日期：带事实时间的照用户说的粒度写「自……起」，否则写记下的那一天（本机时区，和其他给模型看的日期同一口径）。之前是什么、原因落盘时已遮盖密钥，这里只按注入文字处理。
 * 「自……起」的时间取记录表头的现值：这条是现在这个状态的起点，之后纠错改了或清了事实时间，变化记录不跟着改，表头才是准的。
 */
export function recentChangeNote(r: MemoryRecord): string | undefined {
  const head = r.changeTrail?.[0]
  if (head === undefined || head.at !== r.stateSince) return undefined
  const reason = reasonNote(head)
  const day = `${changeDay(head.at)} 更新`
  if (head.kind === 'replace') return `${day}，被替换的旧内容当时是否成立未核实${reason}`
  if (head.kind !== 'state-change') return undefined
  const factTime = currentFactTime(r, head)
  const since = factTime === undefined ? day : `自 ${injectionText(factTime)} 起`
  const previous = head.previous === undefined ? '' : `，之前是「${injectionText(head.previous)}」`
  return `${since}${previous}${reason}`
}

/**
 * 可展示的最近一次状态变化用哪个事实时间：条目当时带了的，取表头的现值（纠错改过就是改后的，清掉了就没有）；条目没带的不拿表头的顶上，
 * 表头那个可能是变化之前沿用下来的。
 */
function currentFactTime(r: MemoryRecord, head: ChangeTrailEntry): string | undefined {
  return head.factTime === undefined ? undefined : r.factTime
}

/** 变化记录里一条的日期：记下的那一天，按本机时区，和其他给模型看的日期同一口径。 */
function changeDay(at: number): string {
  return formatValidity(at).slice(0, 10)
}

/** 原因写在括号里；没有原因不带括号。 */
function reasonNote(entry: ChangeTrailEntry): string {
  return entry.reason === undefined ? '' : `（${injectionText(entry.reason)}）`
}

/**
 * 检索头行里和变化有关的两句：prior 是旧状态命中那一句（命中了旧状态才有），recent 是最近一次变化那一句（见 recentChangeNote）。
 * entry 取自 r.changeTrail（检索候选按旧状态命中时找到的那一条）。
 * 命中的那一条就是可展示的最近变化时合成一句，放在 prior 里、不出 recent：旧摘录和日期不说两遍，原因和「自……起」也不丢。
 * 不是同一条时两句各出；旧状态那一句括号里的日期，带事实时间的用条目自己的事实时间（表头的现值说的是后来的状态，对不上这一条）。
 */
export function searchChangeNotes(r: MemoryRecord, entry: PriorStateEntry | undefined): { prior?: string; recent?: string } {
  const recent = recentChangeNote(r)
  if (entry === undefined) return recent === undefined ? {} : { recent }
  const excerpt = `命中的是旧状态摘录「${injectionText(entry.previous)}」`
  if (recent !== undefined && entry === r.changeTrail![0]) {
    const factTime = currentFactTime(r, entry)
    const since = factTime === undefined ? `${changeDay(entry.at)} 更新成现在的内容` : `自 ${injectionText(factTime)} 起换成现在的内容`
    return { prior: `${excerpt}，${since}${reasonNote(entry)}` }
  }
  const until = entry.factTime === undefined ? changeDay(entry.at) : injectionText(entry.factTime)
  return { prior: `${excerpt}（${until} 之前），这条记忆现在已更新`, ...(recent !== undefined ? { recent } : {}) }
}

/**
 * 索引行：MEMORY.md 与注入索引同一个格式器，两处写法保持一致。名称、摘要、标签按 injectionText 折成一行：
 * 保存不限制摘要单行，多行摘要原样拼进来会在注入里多出标题行之类的结构。
 * file：行末的文件引用，MEMORY.md 给同目录文件名，注入给相对记忆根目录的路径（注入混排 global 与本项目两个目录）。
 * note：注入侧的附加标注（成员行上是无人值守的说明，陈旧度只在主题行上计数），放在文件名之前，让文件名始终在行末；磁盘索引不传。
 */
export function formatIndexLine(r: MemoryRecord, opts: { passive: boolean; file?: string; note?: string }): string {
  const name = injectionText(r.name)
  const tags = r.tags.length > 0 ? ` — ${r.tags.map(injectionText).join(', ')}` : ''
  const tail = `${sourceNote(r)}${opts.note ?? ''}${opts.file === undefined ? '' : ` · ${opts.file}`}`
  if (opts.passive) return `- [${r.id}] ${name}${tags}${tail}`  // passive 同样带低置信标注
  return `- [${r.id}] ${name}（${injectionText(r.summary)}）${tags}${tail}`
}
