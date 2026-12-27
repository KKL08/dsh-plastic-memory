import type { MessageRefCheck } from '../pipeline.ts'
import { parseMessageRef } from '../search/dialogue-format.ts'
import { anchorFactsOf, anchorRangeOf, isRealUserMessage, toolCallOf, type SessionLog, type ToolCallInfo } from '../session-log.ts'
import { DialogueStoreUnavailable, SKIPPED_WATERMARK } from '../storage/dialogue-records.ts'
import type { DialogueEvidence } from '../search/dialogue-evidence.ts'
import type { DialogueSegment } from '../search/dialogue-rank.ts'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import { sessionReadPolicy, sessionTable } from './session-access.ts'
import { dialogueRowOf } from './source.ts'

/** 核对 messageRef 要读的东西：和 memory_source 按引用读是同一组。缺了会话表那三项按这次读不到会话信息处理。 */
export interface QuoteRefDeps {
  host: Pick<SessionLogs, 'readSessionLog'> & Partial<Pick<SessionLogs, 'listSessions'>>
  noReview?: { sessionIds(): Promise<Set<string>> }
  workspacesOf?: ProjectAttributor['ofListed']
  dialogueEvidence?: DialogueEvidence
  /** 原话检索开关：和 memory_source 用同一个判断；不给按关着。 */
  isDialogueEnabled?: () => boolean
  /** 不算工具证据的调用（本插件的工具、读记忆根的），和保存时算写入处锚的证据用同一个。 */
  isExcluded: (call: ToolCallInfo) => boolean
}

/** 保存时的会话上下文里核对要用的部分。 */
export interface QuoteRefContext {
  workspacePath: string | undefined
  session: { id: string; lastSeq: number; turnStartSeq?: number }
  delegation?: object
}

const invalid = (reason: string): MessageRefCheck => ({ kind: 'rejected', code: 'message-ref-invalid', reason })
/** 引用本身用不了（还不存在、不在范围里、对不上）：给出两条出路。 */
const otherRef = (reason: string) => invalid(`${reason}，换成原话检索结果里给的引用，或不带 messageRef 保存`)
/** 这次核对不了：稍后重发，一直不行就先不带它保存、之后补证补上。 */
const unavailable = (reason: string): MessageRefCheck => ({ kind: 'rejected', code: 'message-ref-unavailable', reason: `${reason}；再不行就先不带 messageRef 保存，之后用 corroborate 补上` })
const ORGANIZING = '这个会话的原话还在整理，稍后重发'
/** 库里一行的说话方对应的日志事件类型（同收录规则）。 */
const SPEAKER_EVENT: Record<string, string> = { user: 'user/message', assistant: 'assistant/message', tool: 'tool/result' }

/**
 * 核对模型给的 messageRef 能不能当这次写入的原话出处，能就算出原话出处锚。只在保存时、写入段外调一次。
 * 按顺序，前一步不过就停：原话检索开着 → 引用格式 → 当前会话这一轮里的不另记、还没出现的拒绝 → 会话放行（同原话检索）
 * → 对得上对话记录库里现有的一行 → 读得到那个会话的日志且读到了引用那条 → 工具结果要配得到不是记忆工具的调用 → 那一轮起点有时间。
 * 能引用的范围不超过原话检索能搜到的：会话放行只用 sessionReadPolicy，引用必须对得上库里现有的一行。
 * 读不全（会话表、库在整理或暂不可用、日志读不到或只读到前缀）一律回 message-ref-unavailable，不说对不上；现读的日志和库里那行对不上回对不上。
 * messageRef 来自模型、参数表管不住类型：不是字符串的按格式不对。
 */
export async function checkMessageRef(messageRef: string, context: QuoteRefContext, deps: QuoteRefDeps): Promise<MessageRefCheck> {
  if (deps.isDialogueEnabled?.() !== true) return invalid('原话检索没开，不带 messageRef 保存')
  const ref = typeof messageRef === 'string' ? parseMessageRef(messageRef) : undefined
  if (ref === undefined) return invalid('messageRef 取原话检索结果里给的引用')
  if (ref.sessionId === context.session.id) {
    const [start, end] = anchorRangeOf(context.session)
    if (ref.seq > end) return otherRef('这条消息还不存在')
    if (ref.seq >= start) return { kind: 'same-turn' }
  }

  const { listSessions } = deps.host
  if (listSessions === undefined || deps.noReview === undefined || deps.workspacesOf === undefined) return unavailable('这次读不到会话信息，稍后重发')
  const table = await sessionTable({ listSessions: () => listSessions() }, deps.noReview, deps.workspacesOf)
  const policy = sessionReadPolicy(table, ref.sessionId, context)
  if (!policy.ok) {
    if (policy.kind === 'unavailable') return unavailable('这次读不到会话信息，稍后重发')
    if (policy.kind === 'rejected') return { kind: 'rejected', code: policy.code, reason: '子 agent 只能引用自己会话里的原话，别的会话里的出处带回主会话' }
    return otherRef('这个会话不在能引用的范围里（别的项目、已删除或标了不回看）')
  }

  if (deps.dialogueEvidence === undefined) return unavailable('原话暂不可用，稍后重发')
  let row: DialogueSegment
  try {
    const evidence = deps.dialogueEvidence.open()
    if (evidence.status === 'none') return unavailable('原话暂不可用，稍后重发')
    const found = dialogueRowOf(evidence, ref)
    if (found.kind === 'pending') return unavailable(ORGANIZING)
    if (found.kind === 'missing') {
      // 保存这一路比按引用读多看一步收录水位：引用的序号在那个会话已收到的位置之后（会话还在写、库还没追上，或还一条没收），
      // 是还在整理。归属分不清整段不收的会话（水位记成不收）和水位之内查不到的才是对不上
      const session = evidence.session(ref.sessionId)
      // 移出库的会话水位已写回 -1（removeSession），不用另看 isRemoved
      const watermark = session?.watermark ?? -1
      if (watermark !== SKIPPED_WATERMARK && ref.seq > watermark) return unavailable(ORGANIZING)
      return otherRef('引用对不上现有的原话')
    }
    row = found.rows[0]!
  } catch (err) {
    if (err instanceof DialogueStoreUnavailable) return unavailable('原话暂不可用，稍后重发')
    throw err
  }

  // 宿主只保证读到从 0 起的前缀：没读到引用那条就是这次读不全，不说对不上
  const log = await deps.host.readSessionLog(ref.sessionId)
  const lastRead = log?.events.findLast(e => typeof e.seq === 'number')?.seq
  if (log === null || lastRead === undefined || ref.seq > lastRead) {
    return unavailable('这次读不全那个会话，稍后重发')
  }
  // 宿主改写过会话时，现读的日志和库里那行可能不是同一条：下面配调用、算起点和时间都按日志，先确认两边对得上。
  // 库不会重收水位之内的事件，这种对不上不会自己好，所以回对不上、不让重发
  if (!isSameAsLog(log, row, ref.seq)) return otherRef('引用对不上现有的原话')
  // 工具结果的来源看它配到的调用：记忆工具自己的输出拿来当出处就成了自证，配不到调用的认不出来源。失败的结果照常能引用
  if (row.speaker === 'tool') {
    const call = toolCallOf(log, ref.seq)
    if (call === undefined || deps.isExcluded(call)) return invalid('这条工具结果来自记忆工具本身或认不出来源，换成对话里的原话')
  }
  // 范围和写入处锚同一形状：[那一轮起点, 引用那条]，起点取入库时记下的那一轮 turn/start
  const facts = anchorFactsOf(log, { turnStartSeq: row.turnSeq, lastSeq: ref.seq }, deps.isExcluded)
  // 锚的时间是按时间重新定位的依据，退回写入时刻会定位到那个会话的最后一轮：取不到就记不成出处
  if (facts.startTime === undefined) return invalid('这条原话那一轮没有时间记录，记不成出处，不带 messageRef 保存')
  return {
    kind: 'quote',
    quote: {
      sessionId: ref.sessionId, eventRange: anchorRangeOf({ turnStartSeq: row.turnSeq, lastSeq: ref.seq }), at: facts.startTime,
      ...(facts.initiator !== undefined ? { initiator: facts.initiator } : {}),
      ...(facts.evidence !== undefined ? { evidence: facts.evidence } : {}),
    },
  }
}

/** 现读的日志和库里那行说的是同一条：引用那条的类型和说话方同收录规则、库记的那一轮起点在日志里仍是一轮起点。 */
function isSameAsLog(log: SessionLog, row: DialogueSegment, seq: number): boolean {
  const event = log.events.find(e => e.seq === seq)
  const start = log.events.find(e => e.seq === row.turnSeq)
  if (event === undefined || start?.type !== 'turn/start' || event.type !== SPEAKER_EVENT[row.speaker]) return false
  return row.speaker !== 'user' || isRealUserMessage(log, event)
}
