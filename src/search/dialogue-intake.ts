import { HOST_SESSION_TOOL_NAMES, MEMORY_TOOL_NAMES, type DialogueSpeaker } from '../contract-codes.ts'
import type { SessionLog } from '../session-log.ts'
import { isOwnEvent, isRealUserMessage, messageText, toolCallPairing } from '../session-log.ts'
import { estimateTokens } from '../snapshot.ts'
import { SEGMENT_MAX_TOKENS, splitIntoSegments } from './segments.ts'

/**
 * 结果不是新原话的工具，收录时按调用名认出来跳过：本插件记忆工具的结果来自记忆本身；
 * 宿主会话工具的结果是已有消息的原文，收了同一段原话就有第二个身份，给没给过也认不出来。
 */
const SKIPPED_TOOLS: ReadonlySet<string> = new Set([...MEMORY_TOOL_NAMES, ...HOST_SESSION_TOOL_NAMES])

/** 收录规则的版本：口径变了就加一，写库的一方据此整份重建；只改以后的收录、不需要重建旧行时不加。 */
export const DIALOGUE_INTAKE_VERSION = 1

/** 待写入的一行：一条消息的一段，正文保留原文。 */
export interface DialogueRow {
  sessionId: string
  /** 所属轮的 turn/start 序号。 */
  turnSeq: number
  /** 这条消息的序号。 */
  seq: number
  /** 段序号，没切的是 0。 */
  segment: number
  /** 这条消息的时刻（毫秒）；宿主没给时缺省。 */
  at?: number
  speaker: DialogueSpeaker
  text: string
}

/** 一轮的边界：没有文本行的空轮也有。 */
export interface DialogueTurn {
  sessionId: string
  turnSeq: number
  /** 轮起点的时刻（毫秒）；宿主没给时缺省。 */
  at?: number
}

/** 收录结果；无法确定会话标识或事件归属时整份跳过，不返回部分行。 */
export type DialogueIntake =
  | { kind: 'rows'; rows: DialogueRow[]; turns: DialogueTurn[]; watermark: number }
  | { kind: 'skipped'; reason: 'unknown-boundary' | 'no-session-id' }

/** 宿主在调用已开始但结果未落盘时使用的错误码。 */
export const UNKNOWN_TOOL_OUTCOME = 'TOOL_OUTCOME_UNKNOWN'
/** 宿主在工具调用尚未开始时使用的错误码。 */
export const UNSTARTED_TOOL = 'TOOL_NOT_STARTED'

/** 自有事件末尾待确认收尾的起点；归属不明时不判，由收录入口整份跳过。 */
export function pendingTailStart(log: SessionLog): number | undefined {
  const own = []
  for (const event of log.events) {
    if (!Number.isSafeInteger(event.seq)) continue
    const ownership = isOwnEvent(log, event)
    if (ownership === 'unknown') return undefined
    if (ownership) own.push(event)
  }
  let index = own.length - 1
  const last = own[index]
  const reason = (last?.data as { reason?: { kind?: unknown } } | undefined)?.reason
  if (last?.type !== 'turn/end' || reason?.kind !== 'interrupted') return undefined
  if (own[index - 1]?.type === 'step/end') index -= 1
  while (index > 0) {
    const event = own[index - 1]!
    const code = (event.data as { error?: { code?: unknown } } | undefined)?.error?.code
    if (event.type !== 'tool/result' || (code !== UNKNOWN_TOOL_OUTCOME && code !== UNSTARTED_TOOL)) break
    index -= 1
  }
  return own[index]!.seq
}

/**
 * 水位之后该收的行；日志按事件顺序传入、序号递增，watermark 首次传 -1，之后传上次处理到的序号。
 * 本插件记忆工具和宿主会话工具的结果不收（见 SKIPPED_TOOLS）；工具名按调用配，配不到调用的结果照别的工具收。
 */
export function intakeOf(log: SessionLog, watermark: number): DialogueIntake {
  const sessionId = log.header.id
  if (typeof sessionId !== 'string' || sessionId === '') return { kind: 'skipped', reason: 'no-session-id' }
  const rows: DialogueRow[] = []
  const turns: DialogueTurn[] = []
  let turnSeq: number | undefined
  let nextWatermark = watermark
  const pending = pendingTailStart(log)
  // 每条事件都先喂给配对器，在归属和水位判断之前：调用在上次水位之前、结果在之后也配得上
  const pair = toolCallPairing()
  for (const event of log.events) {
    const paired = pair(event)
    const seq = event.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) continue
    const own = isOwnEvent(log, event)
    if (own === 'unknown') return { kind: 'skipped', reason: 'unknown-boundary' }
    if (!own) continue
    if (pending !== undefined && seq >= pending) continue
    nextWatermark = Math.max(nextWatermark, seq)
    const time = Number.isFinite(event.time) ? { at: event.time } : {}
    // 水位之前的轮起点也要保留，后半轮的新消息仍归到这一轮。
    if (event.type === 'turn/start') {
      turnSeq = seq
      if (seq > watermark) turns.push({ sessionId, turnSeq, ...time })
      continue
    }
    if (seq <= watermark || turnSeq === undefined) continue
    const message = messageText(event)
    if (message === null) continue
    let speaker: DialogueSpeaker
    if (event.type === 'user/message') {
      if (!isRealUserMessage(log, event)) continue
      speaker = 'user'
    } else if (event.type === 'assistant/message') {
      speaker = 'assistant'
    } else if (event.type === 'tool/result') {
      // 收录只按工具名认；保存时核对证据另用 excludesPluginEvidence，还会排除读记忆目录的调用
      if (paired?.call !== undefined && SKIPPED_TOOLS.has(paired.call.name)) continue
      const data = event.data as { message?: { isError?: unknown } }
      if (data.message?.isError !== true && estimateTokens(message.text) > SEGMENT_MAX_TOKENS) continue
      speaker = 'tool'
    } else {
      continue
    }
    for (const [segment, text] of splitIntoSegments(message.text).entries()) {
      rows.push({ sessionId, turnSeq, seq, segment, ...time, speaker, text })
    }
  }
  return { kind: 'rows', rows, turns, watermark: nextWatermark }
}
