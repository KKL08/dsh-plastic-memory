/**
 * 借哪个会话、会话属于哪个项目：网关借会话时用，界面判断「这个会话是不是这个项目的」也用同一套规则。纯函数，单测直接测。
 */
import type { SessionListState } from './host.ts'

/** 服务端记下的会话归属对照：原始 cwd → 项目，或对话 id → 项目。 */
export type WorkspaceMap = Readonly<Record<string, string>>

/** 判断归属用的两份对照；没读到的缺省，按空表。 */
export interface AttributionMaps {
  /** 原始 cwd → 项目。 */
  workspaces?: WorkspaceMap | undefined
  /** 对话 id → 项目。 */
  sessionWorkspaces?: WorkspaceMap | undefined
}

/** 一场对话和判断它属于哪个项目用的对照。 */
export interface AttributedSession extends AttributionMaps {
  sessionId: string
  cwd: string | undefined
}

export type BorrowedSession =
  | { kind: 'none' }
  /** 带着借会话时用的归属对照：判断这个会话属于哪个项目要用同样的两份（见 belongsTo）。 */
  | { kind: 'ready' } & AttributedSession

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

/** 目录对照里记下的项目（cwd 忽略末尾分隔符比较）；没有为 undefined。 */
function lookup(map: WorkspaceMap, cwd: string): string | undefined {
  if (map[cwd] !== undefined) return map[cwd]
  for (const [key, workspacePath] of Object.entries(map)) if (samePath(key, cwd)) return workspacePath
  return undefined
}

/** projects 里包含 cwd 的最深的那个；都不包含为 undefined。 */
function deepestContaining(cwd: string, projects: Iterable<string>): string | undefined {
  let best: string | undefined
  for (const p of projects) {
    if (isWithin(cwd, p) && (best === undefined || stripTrailing(p).length > stripTrailing(best).length)) best = p
  }
  return best
}

/** 服务端记下的这场对话的项目：先按对话 id（同一个目录里的对话可以归不同的项目），没有再按目录；都没记下为 undefined。 */
function recordedWorkspace({ sessionId, cwd, workspaces = {}, sessionWorkspaces = {} }: AttributedSession): string | undefined {
  return sessionWorkspaces[sessionId] ?? (cwd === undefined ? undefined : lookup(workspaces, cwd))
}

/**
 * 会话是否属于项目 workspacePath。项目由服务端认，浏览器半侧认不全（解析不了软链接，也不知道对话挂在哪个工作区上），
 * 所以：服务端记下过就以它为准（见 recordedWorkspace）；没记下过（服务端还没见过这个会话）
 * 就按路径判断，在已知项目（对照里出现过的项目，加上 workspacePath 本身）里取包含 cwd 的最深的那个，
 * 这样嵌套子项目里的会话归子项目，不归外层。
 */
export function belongsTo(session: AttributedSession, workspacePath: string | undefined): boolean {
  if (workspacePath === undefined) return false
  const known = recordedWorkspace(session)
  if (known !== undefined) return samePath(known, workspacePath)
  const { cwd, workspaces = {} } = session
  if (cwd === undefined) return false
  const deepest = deepestContaining(cwd, [...Object.values(workspaces), workspacePath])
  return deepest !== undefined && samePath(deepest, workspacePath)
}

/** 会话所属的项目：服务端记下过就用它，其次包含 cwd 的最深的已知项目，都没有时是原始 cwd（服务端也拿 cwd 本身当作用域）。 */
export function workspaceOf(session: AttributedSession): string | undefined {
  const { cwd, workspaces = {} } = session
  return recordedWorkspace(session) ?? (cwd === undefined ? undefined : deepestContaining(cwd, Object.values(workspaces)) ?? cwd)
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

const stripTrailing = (p: string) => p.replace(/[\\/]+$/, '')

/** 两个路径是否同一处（忽略末尾的分隔符）；任一为 undefined 时不同。 */
export function samePath(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && stripTrailing(a) === stripTrailing(b)
}

/** path 是否就是 dir 或在它下面（按整段比，/w/app-other 不在 /w/app 下）；任一为 undefined 时否。 */
export function isWithin(path: string | undefined, dir: string | undefined): boolean {
  if (path === undefined || dir === undefined) return false
  const p = stripTrailing(path)
  const d = stripTrailing(dir)
  return p === d || p.startsWith(`${d}/`) || p.startsWith(`${d}\\`)
}
