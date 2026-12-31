import type { DialogueRecordStore, DialogueSearchOptions, DialogueSessionState } from '../storage/dialogue-records.ts'
import type { DialogueNeighbors, DialogueSegment } from './dialogue-rank.ts'
import { messageKey, type MessageIdentity } from './message-identity.ts'
import type { SearchConditions } from './search-conditions.ts'
import { MESSAGE_INDEX_RULE } from './segments.ts'

/**
 * 证据读取：按消息身份把原话读回来，以及一个会话收到了哪里。原话检索、记忆带原话、按引用读、保存核对都经它读。
 * 它只给事实：读不到时算「还在整理」还是「对不上」、怎么说明，由各消费者判；会话放不放行由调用方在读之前判。
 * 读取失败照原样抛 DialogueStoreUnavailable。
 */
export interface DialogueEvidence {
  /** 开一次读取，定下读哪一代。每次调用都现看库的状态；还没有库时只有状态。 */
  open(): { status: 'none' } | DialogueEvidenceRead
}

/** 向量一路要的范围：这次读的那一代，和各会话的修订号。修订号随命中带回，补读前核对。 */
export interface DialogueVectorScope {
  gen: number
  /** seqs：带条件时只看这几条消息，至少有一条。 */
  sessions: Array<{ sessionId: string; revision: number; seqs?: ReadonlySet<number> }>
}

/** 一次读取：各方法读的都是开头定下的那一代。全部同步，读完一组相关的内容之前不让出，中途就不会换代或删库。 */
export interface DialogueEvidenceRead {
  /** 开头那一刻库的状态：第一次在建、可读、规则变了在重建（读的是旧的一代）。 */
  readonly status: 'building' | 'ready' | 'rebuilding'
  /** 读的是哪一代：只用来和别处记下的代号比是不是同一代，不用它推断别的。 */
  readonly gen: number
  /** 库里现在读的还是不是开头定下的那一代。让出过之后，接着读之前先问。 */
  isCurrent(): boolean
  /** 这些会话里收过、没被移出的，按传入的先后。带条件时只留有符合条件的消息的会话。 */
  vectorScope(sessionIds: Iterable<string>, conditions?: SearchConditions): DialogueVectorScope
  /** 一条消息开头约 6000 token 的各段和它的总段数；消息不在了给空段、总段数 0。同一次读取里每条消息只查一次库。 */
  indexedSegments(message: MessageIdentity): { segments: DialogueSegment[]; segmentCount: number }
  /** 一条消息的全部段；消息不在了给空段、总段数 0。每次现读：同一次读取里让出过之后，会话可能已经被移出。 */
  allSegments(message: MessageIdentity): { segments: DialogueSegment[]; segmentCount: number }
  /** target 所在会话里序号在 [fromSeq, toSeq] 的全部段，按序号、段号排。凭锚读时 target 是锚终点那条。 */
  segmentsBetween(target: MessageIdentity, fromSeq: number, toSeq: number): DialogueSegment[]
  /** 各目标两侧最近的用户或助手消息，跳过 excludeMessages。键是目标的 messageKey，没有邻居的目标对应空对象。 */
  neighbors(targets: readonly MessageIdentity[], excludeMessages: DialogueSearchOptions['excludeMessages']): Map<string, DialogueNeighbors>
  /** target 所在会话的轮次边界，按先后；没有文本的空轮也在。 */
  turns(target: MessageIdentity): Array<{ turnSeq: number; at: number | undefined }>
  /** 会话收到了哪里：水位、修订号、是不是被移出；没收过给 undefined。 */
  session(sessionId: string): DialogueSessionState | undefined
  /** 会话在不在待建队列里。和 session 分开问：没收过的会话也可能在队里。 */
  isQueued(sessionId: string): boolean
}

type EvidenceStore = Pick<DialogueRecordStore, 'state' | 'session' | 'isQueued' | 'indexedSegmentsOf' | 'segmentsOf' | 'neighborsOf' | 'turnsOf' | 'messageSeqsIn'>

/** 由对话记录库实现的证据读取：库里会话序号不重用，读的时候只用身份里的会话和序号。 */
export function createDialogueEvidence(store: EvidenceStore): DialogueEvidence {
  const readAt = (status: DialogueEvidenceRead['status'], gen: number): DialogueEvidenceRead => {
    const indexed = new Map<string, ReturnType<DialogueEvidenceRead['indexedSegments']>>()
    return {
      status, gen,
      isCurrent: () => {
        const current = store.state()
        return current.status !== 'none' && current.read.gen === gen
      },
      vectorScope: (sessionIds, conditions) => {
        const wanted = conditions && store.messageSeqsIn(gen, conditions)
        return {
          gen,
          sessions: [...sessionIds].flatMap(sessionId => {
            const seqs = wanted?.get(sessionId)
            if (wanted && !seqs) return []
            const session = store.session(gen, sessionId)
            return session !== undefined && !session.isRemoved ? [{ sessionId, revision: session.revision, ...seqs && { seqs } }] : []
          }),
        }
      },
      indexedSegments: message => {
        const key = messageKey(message)
        let read = indexed.get(key)
        if (!read) indexed.set(key, read = store.indexedSegmentsOf(gen, message.sessionId, message.seq, MESSAGE_INDEX_RULE))
        return read
      },
      allSegments: ({ sessionId, seq }) => {
        const segments = store.segmentsOf(gen, sessionId, seq, seq)
        return { segments, segmentCount: segments.length }
      },
      segmentsBetween: (target, fromSeq, toSeq) => store.segmentsOf(gen, target.sessionId, fromSeq, toSeq),
      neighbors: (targets, excludeMessages) => {
        const rows = targets.map(({ sessionId, seq }) => ({ sessionId, seq }))
        const found = store.neighborsOf(gen, rows, { excludeMessages })
        // 库按会话和序号给键，换成目标的身份键
        return new Map(targets.map((target, i) => [messageKey(target), found.get(messageKey(rows[i]!)) ?? {}]))
      },
      turns: target => store.turnsOf(gen, target.sessionId),
      session: sessionId => store.session(gen, sessionId),
      isQueued: sessionId => store.isQueued(gen, sessionId),
    }
  }
  return {
    open: () => {
      const state = store.state()
      return state.status === 'none' ? state : readAt(state.status, state.read.gen)
    },
  }
}
