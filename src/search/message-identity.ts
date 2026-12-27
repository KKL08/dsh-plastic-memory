/** 一条原话消息的身份：哪个会话的第几号。 */
export interface MessageIdentity {
  sessionId: string
  seq: number
}

/** 一条消息的身份键：去重、融合、装填都按它认同一条消息。 */
export const messageKey = (message: MessageIdentity): string => JSON.stringify([message.sessionId, message.seq])

/** 原话段的稳定身份；不能靠正文去重，相同的话可能说过多次。 */
export const segmentKey = (segment: MessageIdentity & { segment: number }): string => JSON.stringify([segment.sessionId, segment.seq, segment.segment])

/** 一轮的键：会话 + 这一轮 turn/start 的序号。 */
export const turnKey = (turn: { sessionId: string; turnSeq: number }): string => JSON.stringify([turn.sessionId, turn.turnSeq])
