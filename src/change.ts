import { anchorSourceMode, anchorsOf, isQuoteAnchor, QUOTE_ANCHOR_KIND, type ChangeKind, type MemoryRecord, type SourceAnchor } from './record-schema.ts'

/**
 * 定改动性质的三个问题：保存说明和缺改动性质时的引导共用这一份。
 * 每行一个问题，按顺序问，哪一问定下了性质就停。
 */
export const CHANGE_KIND_QUESTIONS = [
  '1. 正文要不要改？不用改，只是同一件事又被提到：change=corroborate，只传 id 和 sourceMode（有原话出处时加上 messageRef）。',
  '2. 旧内容现在是否仍全部成立？成立，只是补条件、原因、步骤、例外：change=refine，只增不删。',
  '3. 旧内容当时成立吗？当时成立、现在变了：change=state-change，旧内容留成历史版本，changeReason 写变化的原因；当时就不对：change=correct。拿不准当时成不成立，按 state-change。',
].join('\n')

/** 出处清单最多留几个锚：新的在前，超出的从最旧的丢。 */
export const SOURCE_TRAIL_CAP = 8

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
  /** 状态变化并进了上一次留的历史版本（没有新留档）：旧锚没有历史版本可跟，留在清单里。 */
  isMergedIntoLastVersion?: boolean
}

function stampAnchor(anchor: ChangeAnchor, change: string, by: string, at: number, isQuote = false): SourceAnchor {
  return {
    sessionId: anchor.sessionId, eventRange: anchor.eventRange, sourceMode: anchor.sourceMode, at: anchor.at ?? at,
    ...(anchor.initiator !== undefined ? { initiator: anchor.initiator } : {}),
    ...(anchor.evidence !== undefined ? { evidence: anchor.evidence } : {}),
    change, by,
    ...(isQuote ? { kind: QUOTE_ANCHOR_KIND } : {}),
  }
}

/** 这次写入落到出处清单最前的锚：写入处在前，有原话出处时接在它后面。 */
function stampedAnchors(change: Pick<Change, 'anchor' | 'quote' | 'by' | 'at'>, kind: string): SourceAnchor[] {
  if (change.anchor === undefined) return []
  const anchor = stampAnchor(change.anchor, kind, change.by, change.at)
  return change.quote === undefined ? [anchor] : [anchor, stampAnchor(change.quote, kind, change.by, change.at, true)]
}

/**
 * 出处清单封顶（新的在前），保住两种锚：最近一个写下内容的锚（不是补证），最近一个原话出处锚。
 * 注入的无人值守标注看的是最近一次写下内容的锚，原话出处是回到原对话的唯一入口，补证多了两者都不能被挤没。
 * 截取前几个之后，受保护的锚落在截掉的部分里，就按新旧顺序放回末尾，挤掉留下部分里最旧的不受保护的锚。
 */
function cappedTrail(trail: readonly SourceAnchor[]): SourceAnchor[] {
  const kept = trail.slice(0, SOURCE_TRAIL_CAP)
  const guarded = new Set([trail.find(a => a.change !== 'corroborate'), trail.find(isQuoteAnchor)].filter(a => a !== undefined))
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
 * | 补证     | 不动       | 刷新                   | 加锚                     | 不动             |
 * | 细化     | 按 fields  | 来源是用户明说才刷新   | 加锚                     | 记这一次         |
 * | 纠错     | 按 fields  | 同上                   | 加锚                     | 记这一次         |
 * | 状态变化 | 按 fields  | 刷新                   | 只留这次的锚（旧锚随历史版本走） | 记这一次，状态起点改成这一刻 |
 *
 * 带原话出处时，它接在这次的写入处锚后面（状态变化只留这两个）。source 始终等于这次写入处锚的会话、事件范围、来源方式。
 */
export function applyChange(current: MemoryRecord, change: Change): MemoryRecord {
  const { kind, at } = change
  const stamped = stampedAnchors(change, kind)
  const isFreshTrail = kind === 'state-change' && change.isMergedIntoLastVersion !== true
  const provenance = stamped.length === 0
    ? {}
    : { source: sourceOf(stamped[0]!), sourceTrail: isFreshTrail ? stamped : cappedTrail([...stamped, ...anchorsOf(current)]) }

  if (kind === 'corroborate') {
    // 多了一处佐证：把握只升不降
    const given = change.fields.confidence
    const confidence = given === undefined ? current.confidence : Math.max(current.confidence, given)
    return { ...current, ...provenance, confidence, lastConfirmedAt: at }
  }
  const isUserStated = change.anchor?.sourceMode === 'user-explicit'
  return {
    ...current,
    ...change.fields,
    ...provenance,
    updatedAt: at,
    lastConfirmedAt: kind === 'state-change' || isUserStated ? at : current.lastConfirmedAt,
    lastChange: { kind, at, op: change.op, by: change.by, ...(change.reason !== undefined ? { reason: change.reason } : {}) },
    ...(kind === 'state-change' ? { stateSince: at } : {}),
  }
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
