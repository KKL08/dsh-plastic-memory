/**
 * 一个范围的分数能不能写、分数旁画哪种圆点：左栏、顶部概况、体检页的分数都按它。
 */
import type { CheckupView, HealthView } from '../../src/gui/contract.ts'
import type { LocaleKey } from '../locales.ts'
import type { MarkerKind } from '../ui/StatusMarker.tsx'

type ScopeHealth = HealthView['layers'][number]
type ScopeEntry = CheckupView['scopes'][number]

/**
 * 从没查过：没有体检完成记录，梦境里的体检一步也没查成过（梦境体检不写完成记录，只在梦境范围的体检视图带 dreamsCheckedAt）。
 * 体检页标题、顶部健康分、左栏、健康分明细都按这一个口径。
 */
export function isNeverChecked(lastCheckupAt: number | null, entry: Pick<ScopeEntry, 'dreamsCheckedAt'> | undefined): boolean {
  return lastCheckupAt === null && entry?.dreamsCheckedAt === undefined
}

/**
 * 分数能不能写：有密钥不打分；从没查过也不写，只有规则检查的分数会让人误以为体检过了。
 * entry 是同一范围在体检视图里的那一项：梦境查成过时分数照写（分数由健康视图按梦境体检写下的内容检查结果算出，和手动体检同一套算法）。
 */
export function scoreOf(health: ScopeHealth | undefined, entry: Pick<ScopeEntry, 'dreamsCheckedAt'> | undefined): number | 'secret' | undefined {
  if (health === undefined) return undefined
  if (health.gate.secret || health.score === null) return 'secret'
  return isNeverChecked(health.lastCheckupAt, entry) ? undefined : health.score
}

/** 没有分数可写时怎么说：体检过、只是还没查完过的，不说「还没体检过」。 */
export function unscoredKey(entries: readonly (Pick<ScopeEntry, 'lastResult'> | undefined)[]): LocaleKey {
  return entries.some(e => e != null && e.lastResult !== null) ? 'health.unscored.partial' : 'health.unscored'
}

/** 分数旁的分档圆点：良好绿、需要留意琥珀、有问题红。 */
export const SCORE_MARKER = { green: 'ok', amber: 'pending', red: 'error' } as const satisfies Record<ScopeHealth['tier'], MarkerKind>
