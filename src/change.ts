import { anchorSourceMode, anchorsOf, CONFIDENCE_BY_SOURCE, hasStaleFactTime, isQuoteAnchor, QUOTE_ANCHOR_KIND, type ChangeKind, type ChangeTrailEntry, type MemoryRecord, type SourceAnchor } from './record-schema.ts'
import type { ContentAsOf } from './record-schema.ts'
import { clipText } from './save-signals.ts'
import { maskSecrets } from './secrets.ts'

/**
 * 定改动性质的三个问题和一条时间先后的规则：保存说明和缺改动性质时的引导共用这一份。
 * 前三行按顺序问，哪一问定下了性质就停；末行管晚到和时间不明的信息。
 */
export const CHANGE_KIND_QUESTIONS = [
  '1. 正文、有效期、事实时间都不用改，只是同一件事又被提到：corroborate，只刷新确认时间、记下这次的出处。',
  '2. 旧内容现在仍然全部成立，只是补细节、条件、原因、步骤、例外、进展或换个说法：refine，旧内容里成立的信息都留着。',
  '3. 旧内容现在不成立了：当时成立、现在情况换了，用 state-change，正文写成现在的样子，旧正文存成历史版本；当时就记错了，用 correct，直接改掉，不留历史；说不清当时成不成立，用 replace，旧正文存成历史版本，由插件标为未核实。',
  '当前状态以时间上最新的信息为准：晚到的旧消息只作为过去的情况补进去，分不清先后的不改当前状态；确认现在已经变了、只是不知道哪天变的，照常更新，时间按已知的精度写。',
].join('\n')

/** 出处清单最多留几个锚：新的在前，超出的从最旧的丢。 */
export const SOURCE_TRAIL_CAP = 8
/** 变化记录最多留几条：新的在前，超出的移出最旧的，不另存。它只提示最近几次怎么变的，完整的旧内容在历史版本里。 */
export const CHANGE_TRAIL_CAP = 3
/** 变化记录里之前是什么、原因各留多少个码点，超了截断加省略号：一句话够认出是哪次变化。模型实际写多长由改动性质评测量出（scripts/eval-change-kind.ts 的长度分布）。 */
export const CHANGE_TRAIL_TEXT_LIMIT = 80

/** 这次写入的出处：出自哪个会话的哪段事件、依据是什么来源方式。时间、改动性质、谁写的由落盘时补上。 */
export interface ChangeAnchor {
  sessionId: string
  eventRange: [number, number]
  sourceMode: string
  /** 当轮起点那条消息的宿主来源标记；读不到时缺省。 */
  initiator?: string
  /** 锚范围里有没有用户本人的话、有没有算数的工具结果；读不到日志时缺省。 */
  evidence?: { user: boolean; tool: boolean }
  /** 锚起点事件的时间；读不到时取写入时刻。 */
  at?: number
  /** 多句依据里最后一句的时间，与定位出处的起点分开。 */
  saidAt?: number
  /** 宿主和终点那一行原文的摘要（见 sourceAnchorSchema）；DeepSeek Harness 不给。 */
  host?: string
  digest?: string
}

/** 一次内容改动可以带的字段。补证时都不生效。 */
export type ChangeFields = Partial<Pick<MemoryRecord,
  'name' | 'type' | 'tags' | 'content' | 'summary' | 'confidence' | 'validFrom' | 'validTo' | 'supersedes' | 'globalCandidate' | 'delegation' | 'related' | 'premises' | 'factTime' | 'recall'>>

export interface Change {
  kind: ChangeKind
  /** 要改的字段和新值；键在就改（值是 undefined 即清掉），键不在的保留原值。 */
  fields: ChangeFields
  /** 不给时出处清单和 source 原样不动（没有会话可指的后台写入）。 */
  anchor?: ChangeAnchor
  /** 原话出处：这次写入的内容提炼自哪段过往原话（保存时带 messageRef 并核对过）。只和 anchor 一起生效，记在写入处锚后面。 */
  quote?: ChangeAnchor
  /** 谁写的：前台主会话、子 agent、界面、记忆梦境。取值和操作日志的发起方同一套。 */
  by: string
  /** 这次写入的操作 id：记进最近一次内容改动，撤销时据此认「现在的内容是哪一次写下的」。 */
  op: string
  at: number
  /** 这次改动的原因（一句话）：记进最近一次内容改动，状态变化留历史版本时从那里取。 */
  reason?: string
  /**
   * 状态变化没有新留历史版本：旧锚没有版本可跟，留在出处清单里。merged：并进了上一次留的那版（变化记录改最前那条）；
   * appended：旧正文原样在新正文开头，这次不另存（变化记录照常新增一条）。
   */
  unversioned?: 'merged' | 'appended'
  /** 之前是什么：旧正文里的一段原文。只有状态变化记进变化记录。 */
  previous?: string
  /** 这次保存显式给了的事实时间：只有状态变化记进变化记录。fields.factTime 带着沿用的旧值，看不出这次给没给，所以单独传。 */
  givenFactTime?: string
  /** 这份内容定下来的时间，和执行改写的时刻分开。 */
  asOf?: ContentAsOf
}

function stampAnchor(anchor: ChangeAnchor, change: string, by: string, at: number, isQuote = false): SourceAnchor {
  return {
    sessionId: anchor.sessionId, eventRange: anchor.eventRange, sourceMode: anchor.sourceMode, at: anchor.at ?? at,
    ...(anchor.saidAt !== undefined ? { saidAt: anchor.saidAt } : {}),
    ...(anchor.initiator !== undefined ? { initiator: anchor.initiator } : {}),
    ...(anchor.evidence !== undefined ? { evidence: anchor.evidence } : {}),
    change, by,
    ...(isQuote ? { kind: QUOTE_ANCHOR_KIND } : {}),
    ...(anchor.host !== undefined ? { host: anchor.host } : {}),
    ...(anchor.digest !== undefined ? { digest: anchor.digest } : {}),
  }
}

/** 这次写入落到出处清单最前的锚：写入处在前，有原话出处时接在它后面。 */
function stampedAnchors(change: Pick<Change, 'anchor' | 'quote' | 'by' | 'at'>, kind: string): SourceAnchor[] {
  if (change.anchor === undefined) return []
  const anchor = stampAnchor(change.anchor, kind, change.by, change.at)
  return change.quote === undefined ? [anchor] : [anchor, stampAnchor(change.quote, kind, change.by, change.at, true)]
}

/**
 * 出处清单封顶（新的在前），保住最近的内容锚、最近的原话锚和最高档里最近的锚。
 * 注入的无人值守标注看的是最近一次写下内容的锚，原话出处是回到原对话的唯一入口，补证多了两者都不能被挤没。
 * 读盘时把握受现存出处的最高档限制，弱补证不能挤掉这一档的最后一个锚。
 * 截取前几个之后，受保护的锚落在截掉的部分里，就按新旧顺序放回末尾，挤掉留下部分里最旧的不受保护的锚。
 */
function cappedTrail(trail: readonly SourceAnchor[]): SourceAnchor[] {
  const kept = trail.slice(0, SOURCE_TRAIL_CAP)
  const strongest = trail.reduce((best, a) =>
    CONFIDENCE_BY_SOURCE[anchorSourceMode(a)] > CONFIDENCE_BY_SOURCE[anchorSourceMode(best)] ? a : best)
  const guarded = new Set([trail.find(a => a.change !== 'corroborate'), trail.find(isQuoteAnchor), strongest].filter(a => a !== undefined))
  const restored = trail.filter(a => guarded.has(a) && !kept.includes(a))
  for (let i = 0; i < restored.length; i++) kept.splice(kept.findLastIndex(a => !guarded.has(a)), 1)
  return [...kept, ...restored]
}

/** 记录顶层的 source：旧版本只认它，来源方式只能是旧版本认得的那几种，认不出的按最弱一档写。 */
function sourceOf(anchor: SourceAnchor): NonNullable<MemoryRecord['source']> {
  return { sessionId: anchor.sessionId, eventRange: anchor.eventRange, sourceMode: anchorSourceMode(anchor) }
}

/**
 * 改动性质的落盘行为表：按声明的性质，在当前这一版上拼出新记录。纯函数，不查门禁、不碰存储。
 *
 * | 性质     | 正文等字段 | 确认时间               | 出处清单                 | 最近一次内容改动 |
 * | 补证     | 不动（只认把握和 delegation） | 刷新                   | 加锚                     | 不动             |
 * | 细化     | 按 fields  | 来源是用户明说才刷新   | 加锚                     | 记这一次         |
 * | 纠错     | 按 fields  | 同上                   | 加锚                     | 记这一次         |
 * | 状态变化 | 按 fields  | 刷新                   | 只留这次的锚（旧锚随历史版本走）；没有新留版本时加锚 | 记这一次，状态起点改成这一刻 |
 * | 替换     | 按 fields  | 刷新                   | 只留这次的锚（旧锚随历史版本走） | 记这一次，状态起点改成这一刻 |
 *
 * 带原话出处时，它接在这次的写入处锚后面（状态变化、替换只留这两个）。source 始终等于这次写入处锚的会话、事件范围、来源方式。
 * 状态变化和替换还往变化记录里写一条（见 nextChangeTrail），其余三种不碰它。
 */
export function applyChange(current: MemoryRecord, change: Change): MemoryRecord {
  const { kind, at } = change
  const stamped = stampedAnchors(change, kind)
  const isTrailed = kind === 'state-change' || kind === 'replace'
  const isFreshTrail = kind === 'replace' || (kind === 'state-change' && change.unversioned === undefined)
  const provenance = stamped.length === 0
    ? {}
    : { source: sourceOf(stamped[0]!), sourceTrail: isFreshTrail ? stamped : cappedTrail([...stamped, ...anchorsOf(current)]) }

  if (kind === 'corroborate') {
    // 多了一处佐证：把握只升不降
    const given = change.fields.confidence
    const confidence = given === undefined ? current.confidence : Math.max(current.confidence, given)
    return { ...current, ...provenance, ...('delegation' in change.fields ? { delegation: change.fields.delegation } : {}), confidence, lastConfirmedAt: at }
  }
  const isUserStated = change.anchor?.sourceMode === 'user-explicit'
  return {
    ...current,
    ...change.fields,
    ...provenance,
    isFactTimeStale: staleFactTime(current, change),
    updatedAt: at,
    lastConfirmedAt: isTrailed || isUserStated ? at : current.lastConfirmedAt,
    lastChange: {
      kind, at, op: change.op, by: change.by,
      ...(change.asOf ? { asOf: change.asOf } : {}),
      ...(change.reason !== undefined ? { reason: change.reason } : {}),
    },
    ...(isTrailed ? { stateSince: at, changeTrail: nextChangeTrail(current, change) } : {}),
  }
}

/** 改完之后事实时间是不是旧内容的：这次给了就不是；状态变化、替换没给就是；其余沿用改之前的判断。没有事实时间的不记。 */
function staleFactTime(current: MemoryRecord, change: Change): boolean | undefined {
  const factTime = 'factTime' in change.fields ? change.fields.factTime : current.factTime
  if (factTime === undefined) return undefined
  if (change.givenFactTime !== undefined) return false
  return change.kind === 'state-change' || change.kind === 'replace' || hasStaleFactTime(current)
}

/** 变化记录里的文字：两级密钥都遮（它只是提示，不需要原文，带了 allowSecret 也遮），再按码点限长。 */
function trailText(text: string): string {
  return clipText(maskSecrets(text, { severity: 'suspected' }), CHANGE_TRAIL_TEXT_LIMIT)
}

/**
 * 状态变化、替换写下之后的变化记录：最前面加一条，超出上限移出最旧的。
 * 并进上一次留档的那次状态变化：最前一条是状态变化、它的时刻还等于写入前的状态起点，说明它就是上一次写下的那条，
 * 把时刻挪到这一刻、给了原因就换原因、给了事实时间就换事实时间（和记录表头一致：这次给了，表头也换成这次的；空字符串是清除，不算给了），
 * 之前是什么留第一次的（合并进的那个历史版本存的是第一次改前的整条）；对不上（没有记录、时刻不等、最前一条是替换）照常新增一条。
 */
function nextChangeTrail(current: MemoryRecord, change: Change): ChangeTrailEntry[] {
  const trail = current.changeTrail ?? []
  const reason = change.reason === undefined ? {} : { reason: trailText(change.reason) }
  const head = trail[0]
  if (change.unversioned === 'merged' && head?.kind === 'state-change' && head.at === current.stateSince) {
    const factTime = change.givenFactTime === undefined || change.givenFactTime === '' ? {} : { factTime: change.givenFactTime }
    return [{ ...head, at: change.at, ...reason, ...factTime }, ...trail.slice(1)]
  }
  const isStateChange = change.kind === 'state-change'
  const entry: ChangeTrailEntry = {
    at: change.at, kind: change.kind,
    ...(isStateChange && change.previous !== undefined ? { previous: trailText(change.previous) } : {}),
    ...reason,
    ...(isStateChange && change.givenFactTime !== undefined ? { factTime: change.givenFactTime } : {}),
  }
  return [entry, ...trail].slice(0, CHANGE_TRAIL_CAP)
}

/**
 * 只改元数据的落盘（注入档位、关联和前提）：按 fields 改，别的都不动。修改时间、确认时间、出处清单、最近一次内容改动原样；
 * 提交标记照常由写入补上。
 */
export function applyMeta(current: MemoryRecord, fields: ChangeFields): MemoryRecord {
  return { ...current, ...fields }
}

/** 新建时的出处：写入处一个锚，给了原话出处再接一个；状态起点等于创建时刻。新建不算内容改动，不写最近一次内容改动。 */
export function initialProvenance(anchor: ChangeAnchor, by: string, at: number, quote?: ChangeAnchor): Pick<MemoryRecord, 'source' | 'sourceTrail' | 'stateSince'> {
  const stamped = stampedAnchors({ anchor, quote, by, at }, 'create')
  return { source: sourceOf(stamped[0]!), sourceTrail: stamped, stateSince: at }
}

/**
 * 这一版从什么时候起成为当前版。旧文件没有状态起点时，取这张状态页自己上一版的结束时间，没有上一版取创建时间。
 */
export function stateStartOf(record: Pick<MemoryRecord, 'stateSince' | 'createdAt'>, lastVersionEndedAt: number | undefined): number {
  return record.stateSince ?? lastVersionEndedAt ?? record.createdAt
}
