import type { MemoryRecord } from '../record-schema.ts'
import type { DialogueSegment } from './dialogue-rank.ts'
import { segmentKey, type MessageIdentity } from './message-identity.ts'

/** 作用域身份包含项目路径，同 id、同正文的不同副本也各记各的。 */
const keyOf = (record: MemoryRecord) => JSON.stringify(record.scope === 'global'
  ? ['global', record.id]
  : ['workspace', record.workspacePath, record.id])

/** 账本认一段原话用的：身份（消息身份、段号）和原文。 */
export type LedgerSegment = MessageIdentity & Pick<DialogueSegment, 'segment' | 'text'>

/** 一次检索里判「这一段原话本会话给过全文」的函数：阈值和会话句柄在检索开头定好，各处共用同一个。 */
export type SegmentGiven = (segment: LedgerSegment) => boolean

/**
 * 本会话成功压缩以来给过的当前版本全文；只存原文和那次完整输出的码点数，不持久化。
 * 记忆条目和原话段各一张表，判法相同：有这一项、正文相同、当时那次输出不超过这次传入的阈值。
 */
export class FullTextLedger {
  private readonly sessions = new WeakMap<object, Map<string, { content: string; outputChars: number }>>()
  /** 原话段：键是 segmentKey，正文按原文比，重建库后切段不同的按没给过。 */
  private readonly segments = new WeakMap<object, Map<string, { text: string; outputChars: number }>>()

  /** 调用方排除阈值未知的情况；没有裁剪服务时传 Infinity，已知时传当前阈值。 */
  has(session: object, record: MemoryRecord, thresholdChars: number): boolean {
    const previous = this.sessions.get(session)?.get(keyOf(record))
    return previous !== undefined && previous.content === record.content && previous.outputChars <= thresholdChars
  }

  /** 仅在输出定稿后登记，records 由收尾函数选出，必须都是这次实际给出的当前版本全文。 */
  record(session: object, records: readonly MemoryRecord[], outputChars: number): void {
    let entries = this.sessions.get(session)
    if (entries === undefined) this.sessions.set(session, entries = new Map())
    for (const record of records) entries.set(keyOf(record), { content: record.content, outputChars })
  }

  /** 这一段在本会话里给过全文；阈值的传法同 has。 */
  hasSegment(session: object, segment: LedgerSegment, thresholdChars: number): boolean {
    const previous = this.segments.get(session)?.get(segmentKey(segment))
    return previous !== undefined && previous.text === segment.text && previous.outputChars <= thresholdChars
  }

  /** 仅在输出定稿后登记，segments 是这次最终输出里给了全文的原话段（key 为 segmentKey），同键覆盖。 */
  recordSegments(session: object, segments: ReadonlyArray<{ key: string; text: string }>, outputChars: number): void {
    let entries = this.segments.get(session)
    if (entries === undefined) this.segments.set(session, entries = new Map())
    for (const { key, text } of segments) entries.set(key, { text, outputChars })
  }

  /** 只清指定会话（记忆条目和原话段两张表），其他会话各自保留。 */
  clear(session: object): void {
    this.sessions.delete(session)
    this.segments.delete(session)
  }
}
