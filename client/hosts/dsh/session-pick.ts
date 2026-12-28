/** 从宿主的会话列表里挑借哪个会话。会话归哪个项目按 client/session-pick.ts 的规则。纯函数，单测直接测。 */
import type { SessionListState } from './host.ts'
import { belongsTo, type AttributionMaps, type BorrowedSession } from '../../session-pick.ts'

function isBorrowable(list: SessionListState, id: string): boolean {
  return list.byId[id] !== undefined && list.byId[id]!.origin !== 'subagent'
}

function newest(list: SessionListState, ids: readonly string[]): string | undefined {
  let best: string | undefined
  for (const id of ids) {
    if (best === undefined || list.byId[id]!.updatedAt > list.byId[best]!.updatedAt) best = id
  }
  return best
}

/** 一档里挑一个：先挑空闲的（命令会立刻插进正在跑的那一轮），都在跑才退回正在跑的，保证界面总能用。 */
function preferIdle(list: SessionListState, ids: readonly string[]): string | undefined {
  return newest(list, ids.filter(id => !list.byId[id]!.running)) ?? newest(list, ids)
}

/** 当前选中的会话：主视图持有它（retainedBy.mainView > 0）。 */
export function selectedSessionId(list: SessionListState): string | undefined {
  return list.ids.find(id => (list.byId[id]?.retainedBy.mainView ?? 0) > 0)
}

export function pickSession(list: SessionListState, workspacePath: string | undefined, maps: AttributionMaps = {}): BorrowedSession {
  const candidates = list.ids.filter(id => isBorrowable(list, id))
  const inWorkspace = workspacePath === undefined ? [] : candidates.filter(id => belongsTo({ sessionId: id, cwd: list.byId[id]!.cwd, ...maps }, workspacePath))
  const selected = selectedSessionId(list)
  const id = preferIdle(list, inWorkspace)
    ?? (selected !== undefined && candidates.includes(selected) ? selected : undefined)
    ?? preferIdle(list, candidates)
  return id === undefined ? { kind: 'none' } : { kind: 'ready', sessionId: id, cwd: list.byId[id]!.cwd }
}
