import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathDigest, resolveEnvDir } from '../../storage/paths.ts'

/** 宿主没设 DSH_HOME 时的数据目录。 */
export function defaultDshDataDir(): string {
  return join(homedir(), '.dsh')
}

/**
 * 宿主认的数据目录，规则同宿主自己的（空白当没设、展开 ~）。实例标识和「是不是默认位置」按它算。
 * 插件自己的记忆根、本机状态目录直接用 DSH_HOME 的原文（见下面几个函数），原文没展开时两边不在一处。
 */
export function dshDataDir(): string {
  return resolveEnvDir(process.env.DSH_HOME, defaultDshDataDir())
}

/** 记忆根的缺省位置。这个和下面两个直接用 DSH_HOME 的原文，不经 resolveEnvDir：改了会让这样设的用户换一个记忆根。 */
export function resolveMemoryRoot(configured: string): string {
  if (configured) return configured
  const dshHome = process.env.DSH_HOME
  return join(dshHome ?? join(homedir(), '.dsh'), 'memories')
}

/**
 * 本机状态目录：只和这台机器有关、不随记忆根同步的库（操作日志、派生索引）住这里，在记忆根之外。
 * 按记忆根的绝对路径分目录，目录名是路径的摘要：换一个记忆根就是另一份。
 */
export function localStateDir(memoryRoot: string): string {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'plastic-memory', pathDigest(memoryRoot))
}

/** 独立解析 $DSH_HOME（与 resolveMemoryRoot 同源），不从 memoryRoot 反推：
 *  memoryRoot 可自定义配置到别处，反推会把内容写进 dsh 永不读取的 AGENTS.md。 */
export function agentsMdPath(): string {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'AGENTS.md')
}
