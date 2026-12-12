/**
 * 一个范围的分数能不能写：左栏、记忆页的分数都按它判。
 */
import type { HealthView } from '../../src/gui/contract.ts'

type ScopeHealth = HealthView['layers'][number]

/** 分数能不能写：有密钥不打分；从没体检过也不写，只有规则检查的分数会让人误以为体检过了。 */
export function scoreOf(health: ScopeHealth | undefined): number | 'secret' | undefined {
  if (health === undefined) return undefined
  if (health.gate.secret || health.score === null) return 'secret'
  return health.lastCheckupAt === null ? undefined : health.score
}
