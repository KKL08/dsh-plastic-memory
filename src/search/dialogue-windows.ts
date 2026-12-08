import type { DialogueNeighbor, DialogueNeighbors } from '../storage/dialogue-records.ts'
import { hasAllTerms, segmentKey } from './dialogue-rank.ts'
import type { DialogueSegment, FilledDialogueSegment, FusedDialogueMessage } from './dialogue-rank.ts'

/** 默认保留五个独立窗口，在上下文跨度与原话预算之间取舍。 */
export const DIALOGUE_MAX_WINDOWS = 5
/** 邻居只提供开头二百码点，把主要预算留给命中正文。 */
export const NEIGHBOR_MAX_CHARS = 200
/** 输入已完成消息融合、权限过滤和附属轮归属；装填不再判档。 */
export interface BuildWindowsInput {
  messages: readonly FusedDialogueMessage[]
  neighbors: ReadonlyMap<string, DialogueNeighbors>
  budgetTokens: number
  attachedTurns: ReadonlySet<string>
  given: ReadonlySet<string>
  alreadyGiven: ReadonlySet<string>
  costOf(segment: DialogueSegment): number
  maxWindows: number
}
/** 输出文字与原文分开保留，段间断点供渲染使用。 */
export interface DialogueWindowSegment extends DialogueSegment {
  originalText: string
  isClipped: boolean
  matched: string[]
  gapBefore: boolean
}
/** 窗口消息保留查询确认的邻接关系，供去尾后重算间隔。 */
export type DialogueWindowMessage = Pick<DialogueSegment, 'sessionId' | 'seq' | 'turnSeq' | 'speaker' | 'at'> & {
  segments: DialogueWindowSegment[]
  matched: string[]
  segmentCount: number
  givenSegments: number
  gapBefore: boolean
  adjacentSeqs: number[]
} & ({ isHit: true } & Pick<FusedDialogueMessage, 'rank' | 'tier' | 'via' | 'originalMatched'> | { isHit: false })
/** 窗口按最佳融合名次定位，收尾不改变原来的划分。 */
export interface DialogueWindow { sessionId: string; rank: number; messages: DialogueWindowMessage[] }
/** 独立段按实际装入顺序排列；text 是原文，windowRank 只在这次装填里有效。 */
export interface DialogueWindowUnit extends DialogueSegment {
  isHit: boolean
  isFull: boolean
  windowRank: number
  /** 邻居所依附的命中消息序号；命中段取自身序号。 */
  ownerSeq: number
  costTokens: number
}
/** 已附轮的新增段沿用轮归属形状，另带融合信息和实际费用。 */
export interface MergedDialogueSegment extends FilledDialogueSegment, Pick<FusedDialogueMessage, 'rank' | 'tier' | 'via' | 'originalMatched'> {
  segmentCount: number
  costTokens: number
}
/** 装填结果保留独立段顺序和合并段费用，便于只缩减独立原话。 */
export interface DialogueWindowFill {
  windows: DialogueWindow[]
  units: DialogueWindowUnit[]
  merged: MergedDialogueSegment[]
  /** 本次已附或新并入的命中段，供最终可见性和查询说明使用。 */
  attachedHits: MergedDialogueSegment[]
  givenBefore: Array<{ sessionId: string; seq: number }>
  omitted: number
  /** 合并消息中已计入 omitted 的消息键，附原话拿掉时不重复计数。 */
  omittedMerged: ReadonlySet<string>
  usedTokens: number
}
const messageKey = (row: { sessionId: string; seq: number }) => JSON.stringify([row.sessionId, row.seq])
const turnKey = (row: { sessionId: string; turnSeq: number }) => JSON.stringify([row.sessionId, row.turnSeq])
type Destination = 'hidden' | 'given' | 'merged' | 'independent'
interface MessagePlan {
  message: FusedDialogueMessage
  destination: Destination
  pending: FusedDialogueMessage['segments']
  neighbors: DialogueNeighbors | undefined
  window: DialogueWindow | undefined
  loaded: boolean
}

function orderedWindow(window: DialogueWindow): DialogueWindow {
  const messages = window.messages.toSorted((a, b) => a.seq - b.seq).map(message => {
    const segments = message.segments.toSorted((a, b) => a.segment - b.segment).map((segment, i, rows) => ({
      ...segment, gapBefore: i > 0 && segment.segment !== rows[i - 1]!.segment + 1,
    }))
    return { ...message, segments, givenSegments: segments.length, matched: [...new Set(segments.flatMap(s => s.matched))] }
  })
  return { ...window, messages: messages.map((message, i) => ({
    ...message,
    // 邻居达到或越过另一条输出消息，说明两者之间没有用户或助手消息。
    gapBefore: i > 0 && !messages[i - 1]!.adjacentSeqs.some(seq => seq >= message.seq) &&
      !message.adjacentSeqs.some(seq => seq <= messages[i - 1]!.seq),
  })) }
}

/** 先定归属与窗口，再按融合名次装命中，最后装邻居。 */
export function buildWindows(input: BuildWindowsInput): DialogueWindowFill {
  const plans: MessagePlan[] = input.messages.map(message => {
    const isAttached = input.attachedTurns.has(turnKey(message))
    const remaining = message.segments.filter(segment => !input.given.has(segmentKey(segment)))
    const pending = remaining.filter(segment => !input.alreadyGiven.has(segmentKey(segment)))
    let destination: Destination
    if (isAttached && !hasAllTerms(message.tier)) destination = 'hidden'
    // 这次附出了命中段的按并到记忆下面走：附原话可能在收尾被去掉，那时由重组再判列进说明行还是计入没有列出
    else if (remaining.length === message.segments.length && pending.length === 0) destination = 'given'
    else if (isAttached) destination = 'merged'
    else destination = 'independent'
    return { message, destination, pending, neighbors: input.neighbors.get(messageKey(message)), window: undefined, loaded: false }
  })
  const independent = plans.filter(plan => plan.destination === 'independent')
  const ranges = independent.map(({ message, neighbors }) => {
    const coverage = [message.seq, neighbors?.before?.seq, neighbors?.after?.seq].filter(seq => seq !== undefined)
    return { coverage, extension: new Set([...coverage, neighbors?.beforeBeyond, neighbors?.afterBeyond]) }
  })
  const parents = independent.map((_, i) => i)
  const rootOf = (index: number): number => {
    while (parents[index] !== index) { parents[index] = parents[parents[index]!]!; index = parents[index]! }
    return index
  }
  // 全部消息先连成分量，靠后的桥接消息也能连接先前的两个窗口。
  for (let i = 0; i < independent.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = ranges[i]!, b = ranges[j]!
      if (independent[i]!.message.sessionId === independent[j]!.message.sessionId &&
        (a.coverage.some(seq => b.extension.has(seq)) || b.coverage.some(seq => a.extension.has(seq)))) parents[rootOf(i)] = rootOf(j)
    }
  }
  const components = new Map<number, MessagePlan[]>()
  for (let i = 0; i < independent.length; i++) {
    const root = rootOf(i)
    const component = components.get(root) ?? []
    component.push(independent[i]!)
    components.set(root, component)
  }
  const windows = [...components.values()].sort((a, b) => a[0]!.message.rank - b[0]!.message.rank).slice(0, input.maxWindows).map(component => {
    const first = component[0]!.message
    const window: DialogueWindow = { sessionId: first.sessionId, rank: first.rank, messages: [] }
    for (const plan of component) plan.window = window
    return window
  })
  const result: DialogueWindowFill = {
    windows: [], units: [], merged: [],
    attachedHits: plans.flatMap(({ message, destination }) => destination === 'merged' ? message.segments.filter(segment => input.given.has(segmentKey(segment))).map(segment => ({
      ...segment, hitTurnSeq: message.turnSeq, isHit: true, isClipped: false, rank: message.rank, tier: message.tier, via: message.via, originalMatched: message.originalMatched, segmentCount: message.segmentCount, costTokens: 0,
    })) : []),
    givenBefore: plans.filter(plan => plan.destination === 'given').map(({ message }) => ({ sessionId: message.sessionId, seq: message.seq })),
    omitted: 0, omittedMerged: new Set(), usedTokens: 0,
  }
  hits: for (const plan of plans) {
    if (plan.destination !== 'merged' && plan.window === undefined) continue
    const message = plan.message
    const segments: DialogueWindowSegment[] = []
    for (const segment of plan.pending) {
      const costTokens = input.costOf(segment)
      if (result.usedTokens + costTokens > input.budgetTokens) break hits
      result.usedTokens += costTokens
      plan.loaded = true
      if (plan.destination === 'merged') {
        result.merged.push({ ...segment, hitTurnSeq: message.turnSeq, isHit: true, isClipped: false,
          rank: message.rank, tier: message.tier, via: message.via, originalMatched: message.originalMatched,
          segmentCount: message.segmentCount, costTokens })
      } else {
        result.units.push({ ...segment, isHit: true, isFull: true, windowRank: plan.window!.rank, ownerSeq: message.seq, costTokens })
        segments.push({ ...segment, originalText: segment.text, isClipped: false, gapBefore: false })
      }
      // 边装边登记消息，预算在下一段耗尽时仍保留已经装入的正文。
      if (segments.length === 1) plan.window!.messages.push({
        sessionId: message.sessionId, seq: message.seq, turnSeq: message.turnSeq, speaker: message.speaker, at: message.at,
        isHit: true, rank: message.rank, tier: message.tier, via: message.via, originalMatched: message.originalMatched,
        segments, matched: [], segmentCount: message.segmentCount, givenSegments: 0, gapBefore: false,
        adjacentSeqs: [plan.neighbors?.before?.seq, plan.neighbors?.after?.seq].filter(seq => seq !== undefined),
      })
    }
  }
  const candidateKeys = new Set(input.messages.map(messageKey))
  const loadedNeighbors = new Set<string>()
  neighbors: for (const plan of plans) {
    if (plan.destination !== 'independent' || !plan.loaded) continue
    const sides: Array<[DialogueNeighbor | undefined, number | undefined]> = [
      [plan.neighbors?.before, plan.neighbors?.beforeBeyond], [plan.neighbors?.after, plan.neighbors?.afterBeyond],
    ]
    for (const [neighbor, beyond] of sides) {
      if (neighbor === undefined) continue
      const key = messageKey(neighbor), segment = segmentKey(neighbor)
      if (candidateKeys.has(key) || loadedNeighbors.has(key) || input.given.has(segment) ||
        input.alreadyGiven.has(segment) || input.attachedTurns.has(turnKey(neighbor))) continue
      const points = [...neighbor.text]
      const isClipped = points.length > NEIGHBOR_MAX_CHARS
      const text = isClipped ? points.slice(0, NEIGHBOR_MAX_CHARS).join('') + '…' : neighbor.text
      const costTokens = input.costOf({ ...neighbor, text })
      if (result.usedTokens + costTokens > input.budgetTokens) break neighbors
      result.usedTokens += costTokens
      loadedNeighbors.add(key)
      result.units.push({ ...neighbor, isHit: false, isFull: !isClipped, windowRank: plan.window!.rank, ownerSeq: plan.message.seq, costTokens })
      plan.window!.messages.push({
        sessionId: neighbor.sessionId, seq: neighbor.seq, turnSeq: neighbor.turnSeq, speaker: neighbor.speaker, at: neighbor.at,
        isHit: false, segments: [{ ...neighbor, text, originalText: neighbor.text, isClipped, matched: [], gapBefore: false }],
        matched: [], segmentCount: neighbor.segmentCount, givenSegments: 1, gapBefore: false,
        adjacentSeqs: [plan.message.seq, beyond].filter(seq => seq !== undefined),
      })
    }
  }
  result.attachedHits.push(...result.merged)
  result.windows = windows.filter(window => window.messages.some(message => message.isHit)).map(orderedWindow)
  const omitted = plans.filter(plan => (plan.destination === 'independent' || plan.destination === 'merged') && plan.pending.length > 0 && !plan.loaded)
  result.omitted = omitted.length
  result.omittedMerged = new Set(omitted.filter(plan => plan.destination === 'merged').map(plan => messageKey(plan.message)))
  return result
}

/** 保留独立段的前缀，合并段与已给说明保持不变。 */
export function trimWindows(fill: DialogueWindowFill, keep: number): DialogueWindowFill {
  const units = fill.units.slice(0, keep)
  const selected = new Set(units.map(segmentKey))
  let omitted = fill.omitted
  const windows = fill.windows.map(window => {
    const messages = window.messages.flatMap(message => {
      const segments = message.segments.filter(segment => selected.has(segmentKey(segment)))
      if (segments.length > 0) return [{ ...message, segments }]
      if (message.isHit) omitted++
      return []
    })
    return orderedWindow({ ...window, messages })
  }).filter(window => window.messages.some(message => message.isHit))
  return { ...fill, windows, units, omitted, usedTokens: [...units, ...fill.merged].reduce((sum, unit) => sum + unit.costTokens, 0) }
}
