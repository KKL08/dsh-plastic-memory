import type { MemoryRecord } from '../record-schema.ts'

/** 作用域身份包含项目路径，同 id、同正文的不同副本也各记各的。 */
const keyOf = (record: MemoryRecord) => JSON.stringify(record.scope === 'global'
  ? ['global', record.id]
  : ['workspace', record.workspacePath, record.id])

/** 本会话成功压缩以来给过的当前版本全文；只存原文和那次完整输出的码点数，不持久化。 */
export class FullTextLedger {
  private readonly sessions = new WeakMap<object, Map<string, { content: string; outputChars: number }>>()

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

  /** 只清指定会话，其他会话各自保留。 */
  clear(session: object): void {
    this.sessions.delete(session)
  }
}
