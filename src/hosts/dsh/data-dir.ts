import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveEnvDir } from '../../storage/paths.ts'

/** 宿主没设 DSH_HOME 时的数据目录。 */
export function defaultDshDataDir(): string {
  return join(homedir(), '.dsh')
}

/**
 * 宿主认的数据目录，规则同宿主自己的（空白当没设、展开 ~）。实例标识和「是不是默认位置」按它算。
 * 插件自己的记忆根、本机状态目录直接用 DSH_HOME 的原文（storage/paths.ts），原文没展开时两边不在一处。
 */
export function dshDataDir(): string {
  return resolveEnvDir(process.env.DSH_HOME, defaultDshDataDir())
}
