import { Context } from '@deepseek-ai/cordis'
import * as dshSession from '@deepseek-ai/dsh-session'
import { SESSION_FORMAT_VERSION, type Session, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'

/** 造会话时可给的头部字段：工作目录和委派关系。 */
export type HostSessionMeta = Partial<Pick<SessionHeader, 'cwd' | 'delegationDepth'>> & { parentSession?: string }

type Build = (header: SessionHeader, seed: readonly SessionEvent[]) => Session

/** 下界宿主（0.2.x）的 Session 是带静态 create 的类；0.3.0 起包里只剩接口，这里取不到值。 */
const legacySession = Reflect.get(dshSession, 'Session') as
  | { create(id: SessionId, seed: readonly SessionEvent[], header: SessionHeader, inheritedEventCount: never): Session }
  | undefined

/**
 * 0.3.0 起的造法：会话建在会话数据上（Session.fromData），数据由 sessionData 服务绑定。
 * 这里的服务只在内存里放数据、没有可打开的存档，和宿主无持久化时的数据提供方一样。
 * 下界宿主没有这几个包和导出：导入只在 0.3.0 分支里执行，类型检查在下界上跳过这几行。
 */
async function fromSessionData(): Promise<Build> {
  // @ts-ignore 下界宿主没有 dsh-session-store
  const { Session: HostSession } = await import('@deepseek-ai/dsh-session-store')
  // @ts-ignore 下界宿主没有 dsh-session-data
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  // @ts-ignore 下界宿主的 dsh-session 不导出 checkSessionLog
  const { checkSessionLog } = await import('@deepseek-ai/dsh-session')
  const dataOf = (header: SessionHeader, seed: readonly SessionEvent[]) =>
    new ArraySessionData(checkSessionLog(header.id, header, seed, (header.isSeeded ? seed.length : undefined) as never, 'snapshot'), service)
  class MemorySessionData extends SessionDataService {
    // 下界上基类类型是 any，不写出构造器时类型检查把它当成零参
    constructor(ctx: Context) {
      super(ctx)
    }
    createData(header: SessionHeader, options: { seed?: readonly SessionEvent[] }) {
      return Promise.resolve(dataOf(header, options.seed ?? []))
    }
    open(id: SessionId): Promise<never> {
      return Promise.reject(new Error(`测试里没有存档会话 ${id}`))
    }
  }
  const service = new MemorySessionData(new Context())
  return (header, seed) => {
    const session = HostSession.fromData(dataOf(header, seed), { mode: 'create' })
    // 0.2.x 的 Session.create 收到空 seed 也在 seq 0 记一条 session/end-seed，0.3.0 的空数据不记。
    // 补上这条，两个版本造出的日志逐条相同：用例里的 seq 是照这个形状写的。
    // 真宿主 0.3.0 新开的会话从 seq 0 起没有这条，那个形状由宿主契约检查在真宿主上覆盖。
    if (seed.length === 0) session.append('session/end-seed', {})
    return session
  }
}

const build: Build = legacySession === undefined
  ? await fromSessionData()
  : (header, seed) => legacySession.create(header.id, seed, header, seed.length as never)

/**
 * 宿主真 Session（脱离 store：不发 session/event，不落盘）。header 按宿主格式补齐，createdAt 固定为 0；
 * seed 给出时是带着这段历史的会话（fork、重启后续上），继承前缀就是整段 seed。
 * 宿主 0.2.x 与 0.3.0 的造法不同，差异只收在这里。
 */
export function hostSession(id: string, meta: HostSessionMeta = {}, seed: readonly SessionEvent[] = []): Session {
  const { parentSession, ...rest } = meta
  return build({
    version: SESSION_FORMAT_VERSION, id: id as SessionId, createdAt: 0, isSeeded: seed.length > 0, ...rest,
    ...(parentSession === undefined ? {} : { parentSession: parentSession as SessionId }),
  }, seed)
}
