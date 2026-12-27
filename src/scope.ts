import { z } from 'zod'

/**
 * 作用域的身份：一个作用域在代码里只有这一种形状、一套键。叶子，浏览器半侧经 GUI 契约转出使用，不碰 node:*。
 * 形状与 wire、记忆记录同形（字段 workspacePath）。缓存、侧表、待决账本按作用域存东西时，键都由标准键组合得到；
 * 这些键已经落盘，组合方式改了就读不到旧数据。
 */
export const scopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }),
  z.object({ kind: z.literal('workspace'), workspacePath: z.string() }),
])
export type Scope = z.infer<typeof scopeSchema>

export const GLOBAL_SCOPE_KEY = 'global'

/** 标准键（作用域键）：全局为 `global`，项目为它的绝对路径（取原路径，不规范化）。 */
export function scopeKey(scope: Scope): string {
  return scope.kind === 'global' ? GLOBAL_SCOPE_KEY : scope.workspacePath
}

/** 语义缓存的键：`cache_` + 标准键。项目路径是绝对路径，不会与 `cache_global` 撞名。 */
export function scopeCacheKey(scope: Scope): string {
  return `cache_${scopeKey(scope)}`
}

/** 待决账本条目 `workspaces` 里的作用域标签：就是标准键，全局记哨兵 `global`。 */
export function ledgerLabel(scope: Scope): string {
  return scopeKey(scope)
}

/** 账本标签还原成作用域，与 ledgerLabel 互逆。 */
export function scopeOfLedger(label: string): Scope {
  return label === GLOBAL_SCOPE_KEY ? { kind: 'global' } : { kind: 'workspace', workspacePath: label }
}

/** 只带 workspacePath 的写法转成作用域：缺省即全局（记录、命令参数都按这个约定）。 */
export function scopeAt(workspacePath: string | undefined): Scope {
  return workspacePath === undefined ? { kind: 'global' } : { kind: 'workspace', workspacePath }
}

/** 记忆所在的作用域。项目记忆缺 workspacePath 时为 undefined（定位不到）。 */
export function scopeOfMemory(memory: { scope: 'global' | 'workspace'; workspacePath?: string | undefined }): Scope | undefined {
  if (memory.scope === 'global') return { kind: 'global' }
  return memory.workspacePath === undefined ? undefined : { kind: 'workspace', workspacePath: memory.workspacePath }
}

/** 会话可用范围：这场会话在哪个项目、用不用全局记忆。 */
export interface SessionScope {
  /** 当前项目的键；没认出项目时为 undefined。 */
  readonly workspacePath: string | undefined
  /** 这场会话用不用全局记忆。DSH 上恒为 true。 */
  readonly usesGlobal: boolean
}

/** 开关可以不给的写法（治理上下文、保存流水线、快照缓存）补成会话可用范围：不给按用全局。缺省只在这里补。 */
export function sessionScopeOf(source: { readonly workspacePath: string | undefined; readonly usesGlobal?: boolean | undefined }): SessionScope {
  return { workspacePath: source.workspacePath, usesGlobal: source.usesGlobal ?? true }
}

/** 会话的可见集合，一批读按它展开成目录。src/ 里只在这里构造。 */
export function visibleScope(session: SessionScope): { kind: 'visible' } & SessionScope {
  return { kind: 'visible', workspacePath: session.workspacePath, usesGlobal: session.usesGlobal }
}

/** 这条记忆是全局的、而这场会话不用全局记忆：对它按别的项目的记忆处理。各处判可见都先问这里，再比项目。 */
export function isGlobalHidden(record: { scope: 'global' | 'workspace' }, session: SessionScope): boolean {
  return record.scope === 'global' && !session.usesGlobal
}

/**
 * 按 id 定位到记录之后，写回和删除它用的目标。入口算好显式传给存储，不靠存储的缺省。
 * - 会话用全局记忆：按记录自己的项目做会话视角定位，和存储的缺省目标相同，写和删会连带清掉全局的同 id 副本；
 * - 不用：只认记录自己所在的作用域，全局的同 id 副本和它的历史不动。项目记忆缺 workspacePath 的给一个定位不到的项目，
 *   不能退回会话视角：那样会动到全局那份。
 */
export function writeTargetOf(
  record: { scope: 'global' | 'workspace'; workspacePath?: string | undefined }, session: SessionScope,
): Scope | { kind?: never; workspacePath: string | undefined } {
  if (session.usesGlobal) return { workspacePath: record.workspacePath }
  return scopeOfMemory(record) ?? { kind: 'workspace', workspacePath: '' }
}

/** 两个作用域是否同一个：都是全局，或同一个项目路径（末尾带不带分隔符都算同一个）。 */
export function sameScope(a: Scope, b: Scope): boolean {
  if (a.kind === 'global' || b.kind === 'global') return a.kind === b.kind
  return trimTrailingSeparator(a.workspacePath) === trimTrailingSeparator(b.workspacePath)
}

/** 记忆是否属于这个作用域：按标准键精确比较。存储层按目录区分项目，末尾分隔符不同就是另一个目录，规范化只用于界面判等（sameScope）。 */
export function isInScope(memory: { scope: 'global' | 'workspace'; workspacePath?: string | undefined }, scope: Scope): boolean {
  const own = scopeOfMemory(memory)
  return own !== undefined && scopeKey(own) === scopeKey(scope)
}

/** 去掉末尾的 `/` 或 `\`；根目录本身保留。 */
function trimTrailingSeparator(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed === '' ? path.slice(0, 1) : trimmed
}
