/**
 * 体检视图里各范围的职责在界面上的几个判断：体检设置、概览卡、「全部」的菜单和「单独设置的」、健康分明细共用。
 * 梦境范围的判断本身在 src/gui/contract.ts（isDreamsScope），服务端判横向冲突卡的梦境说明也用它。
 */
import { isDreamsScope, type CheckupView, type DreamsCoverage } from '../../src/gui/contract.ts'

type ScopeEntry = CheckupView['scopes'][number]

export { isDreamsScope }

/** 梦境的检查状态里要你知道的三种，带琥珀圆点：很久没查成、从没查成、本周用量到顶。 */
export const DREAMS_ALERT_STATES: ReadonlySet<DreamsCoverage> = new Set<DreamsCoverage>(['stale', 'never', 'quota'])

/** 有范围的梦境设置读不到：自动体检全部暂停（「全部」的「单独设置的」只写这一句）。 */
export function isDreamsUnreadable(view: CheckupView): boolean {
  return view.scopes.some(s => s.dreamsCoverage === 'unreadable')
}

/** 有记忆的范围：「全部」体检会查的范围。「全部」的「单独设置的」和菜单按它列单独设置的、开了梦境的。 */
export function hasMemories(entry: ScopeEntry): boolean {
  return entry.isCheckable
}

/**
 * 「全部」里不按默认频率走的两类：单独设了频率的普通范围、开了梦境的范围（不论它原来设没设）。
 * 职责看不出的（缺字段、梦境设置读不到）两类都不算。
 */
export function offDefaultScopes(view: CheckupView): { own: ScopeEntry[]; dreams: ScopeEntry[] } {
  const listed = view.scopes.filter(hasMemories)
  return {
    own: listed.filter(s => s.isOwn && s.checkupDuty === 'full'),
    dreams: listed.filter(s => isDreamsScope(s.checkupDuty)),
  }
}
