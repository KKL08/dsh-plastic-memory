/**
 * 梦境会话里收下的那份计划，挂到提交它的那一轮上，做法同 saved-turn.ts。结果卡在 `conversation.chat.turnTail` 里读它：
 * 宿主把做完那一轮的工具调用收起来，卡片留在工具行里要点开两层才看得到。一场只收一份，没采用的留在工具行里写原因。
 */
import { DREAM_SUBMIT_TOOL, parseDreamSubmission } from '../../../../src/gui/contract.ts'
import { matchToolTurn, type ToolCallData, type ToolResultData, type TurnDefinition, type TurnStartData } from './saved-turn.ts'

/** Turn 数据的 key，也是 Definition 的 kind。 */
export const DREAM_TURN_KEY = 'plastic-memory-dream'

export interface DreamTurnData {
  readonly argsRaw: string
}

interface State {
  readonly turn: number
  readonly calls: ReadonlyMap<string, string>
  readonly submitted?: DreamTurnData
}

export type DreamTurnDefinition = TurnDefinition<State, DreamTurnData>

export const dreamTurnDefinition: DreamTurnDefinition = {
  kind: DREAM_TURN_KEY,
  match: matchToolTurn,
  start: (_context, { event }) => ({ turn: (event.data as TurnStartData).turn, calls: new Map() }),
  update({ state }, { event }) {
    if (event.type === 'tool/call') {
      const call = event.data as ToolCallData
      return call.name === DREAM_SUBMIT_TOOL ? { ...state, calls: new Map(state.calls).set(String(call.callId), call.arguments) } : state
    }
    if (event.type !== 'tool/result') return state
    const { message } = event.data as ToolResultData
    const argsRaw = state.calls.get(String(message.source.callId))
    if (argsRaw === undefined || message.isError === true) return state
    const text = message.content.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('\n')
    return parseDreamSubmission(text)?.status === 'submitted' ? { ...state, submitted: { argsRaw } } : state
  },
  buildLocationData: ({ state }, scope) => (scope !== 'turn' || state?.submitted === undefined ? null
    : { kind: 'turn', turn: state.turn, key: DREAM_TURN_KEY, value: state.submitted }),
}
