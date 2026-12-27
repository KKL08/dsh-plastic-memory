/**
 * 一条原话消息的身份：哪个会话的第几号，外加两个可选项。会话序号不会重用的宿主（DeepSeek Harness）上两项恒为空，
 * 会话和序号就够认；序号会重用的宿主上，同一个序号可能对着两段不同的话，要靠可选项分开。
 */
export interface MessageIdentity {
  sessionId: string
  seq: number
  /** 这条消息来自哪个宿主。 */
  sourceHost?: string
  /** 这条消息在宿主那里那份原始记录的指纹。 */
  fingerprint?: string
}

type IdentityMarks = Pick<MessageIdentity, 'sourceHost' | 'fingerprint'>

/** 身份里会话和序号之外的部分，只留有值的项。 */
export function marksOf({ sourceHost, fingerprint }: IdentityMarks): IdentityMarks {
  return { ...(sourceHost === undefined ? {} : { sourceHost }), ...(fingerprint === undefined ? {} : { fingerprint }) }
}

/** 从带着身份的数据里只取身份。 */
export function identityOf(message: MessageIdentity): MessageIdentity {
  return { sessionId: message.sessionId, seq: message.seq, ...marksOf(message) }
}

/** 可选项都空着时不进键，键里就只有会话和序号。 */
const markParts = ({ sourceHost, fingerprint }: IdentityMarks) => sourceHost === undefined && fingerprint === undefined ? [] : [sourceHost ?? null, fingerprint ?? null]

/** 一条消息的身份键：去重、融合、装填都按它认同一条消息。 */
export const messageKey = (message: MessageIdentity): string => JSON.stringify([message.sessionId, message.seq, ...markParts(message)])

/** 原话段的稳定身份；不能靠正文去重，相同的话可能说过多次。 */
export const segmentKey = (segment: MessageIdentity & { segment: number }): string => JSON.stringify([segment.sessionId, segment.seq, segment.segment, ...markParts(segment)])

/** 一轮的键：会话 + 这一轮 turn/start 的序号。 */
export const turnKey = (turn: { sessionId: string; turnSeq: number }): string => JSON.stringify([turn.sessionId, turn.turnSeq])
