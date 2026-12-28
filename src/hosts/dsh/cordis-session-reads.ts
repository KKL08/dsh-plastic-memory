import type { Session } from '@deepseek-ai/dsh-session'
import type { SaveDelegation } from '../../capabilities/call.ts'

/**
 * 宿主投影注册表里插件用到的读法：按键读状态。宿主 0.2.2 起这个读法的状态类型是 unknown（0.2.1 按键表给具体类型），
 * 插件按自己读的字段局部写类型，两版宿主都能编译。
 */
export interface ProjectionReader {
  stateOf(session: Session, key: string): unknown
}

// 宿主 subagent 投影（dsh-subagent 注册）的内部状态：插件只读 identity.mode，按宿主形状局部写这一项，
// 不为一个键把 dsh-subagent 及其一串宿主 peer 拉进开发依赖。无有效描述符时状态是 {}。
type SubagentState = { identity?: { mode: SaveDelegation['mode'] } }

/** 宿主会话 header 的 delegationDepth：子 agent 为父深度 + 1，主会话缺省（按 0）。 */
export function delegationDepthOf(session: { header: { delegationDepth?: number } } | undefined): number {
  return session?.header.delegationDepth ?? 0
}

/** 宿主会话 header 里根会话解析用到的三项（宿主写入后不变）。 */
export interface DelegationHeader {
  id: string
  delegationDepth?: number
  parentSession?: string
}

/**
 * 根会话：沿 parentSession 往上走，遇到深度为 0（或缺省）的会话即停，它就是根——用户 fork 出来的主会话也在这里停，
 * 是它自己那棵树的根。最多走 start 的深度那么多跳；任何一跳读不到、或走满仍没到深度 0，返回 undefined（记录照存、不带根）。
 */
export async function resolveRootSessionId(
  start: DelegationHeader,
  lookup: (id: string) => Promise<DelegationHeader | undefined>,
): Promise<string | undefined> {
  let current = start
  for (let hop = 0; hop < delegationDepthOf({ header: start }); hop++) {
    if (current.parentSession === undefined) return undefined
    const parent = await lookup(current.parentSession)
    if (parent === undefined) return undefined
    if (delegationDepthOf({ header: parent }) < 1) return parent.id
    current = parent
  }
  return undefined
}

/**
 * 子会话是一次性还是持久型：读宿主 subagent 投影的 identity.mode，不读日志、不落盘。没有 identity（{}）按一次性；
 * 服务缺席、投影未注册、读取抛错也按一次性，fallback 写明原因（由调用方决定怎么留痕）。
 */
export function subagentModeOf(
  projections: ProjectionReader | undefined,
  session: Session,
): { mode: SaveDelegation['mode']; fallback?: string } {
  if (projections === undefined) return { mode: 'one-shot', fallback: 'sessionProjections service is absent' }
  try {
    const state = projections.stateOf(session, 'subagent') as SubagentState | undefined
    if (state === undefined) return { mode: 'one-shot', fallback: 'subagent projection is not registered' }
    return { mode: state.identity?.mode ?? 'one-shot' }
  } catch (error) {
    return { mode: 'one-shot', fallback: `projection read threw: ${String(error)}` }
  }
}

/**
 * 会话此刻在模型上下文里的消息序号（宿主的 surface.nodes）。不是一串整数时为 undefined：宿主没给清单，或给的形状不认得。
 * 原样交回宿主那份清单，不复制。
 */
export function inContextSeqsOf(session: object): readonly number[] | undefined {
  const nodes = (session as { surface?: { nodes?: unknown } }).surface?.nodes
  return Array.isArray(nodes) && nodes.every(Number.isInteger) ? nodes as number[] : undefined
}
