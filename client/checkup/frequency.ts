/**
 * 自动体检频率的叫法，和「全部」的自动体检概况。
 */
import type { AutoCheckupFrequency, CheckupView } from '../../src/gui/contract.ts'
import { formatNumber, type Translate } from '../i18n.tsx'
import { scopeLabel } from '../nav.ts'
import { hasMemories, isDreamsUnreadable, offDefaultScopes } from './dreams-duty.ts'

/** 频率的叫法：仅手动 / 每天 / 每 N 天。 */
export function frequencyText(frequency: AutoCheckupFrequency, t: Translate): string {
  return frequency === 'manual' ? t('checkup.auto.manual') : frequency === 1 ? t('checkup.auto.daily') : t('checkup.auto.days', { n: formatNumber(frequency) })
}

/** 「全部」末尾按名字列的上限：超过只报个数。 */
const NAMED_LIMIT = 3

/**
 * 「全部」的自动体检概况（一段或几段）：默认频率，单独设置的、开了梦境的范围各自 3 个以内写名字，超过写个数；
 * 全是仅手动且没有这两类时不写；所有范围都开了梦境时只写一句。两类的口径见 dreams-duty.ts（有记忆的范围）。
 */
export function autoSummary(view: CheckupView, t: Translate): string[] {
  if (isDreamsUnreadable(view)) return [t('checkup.status.dreams.unreadable')]
  const { own, dreams } = offDefaultScopes(view)
  const listed = view.scopes.filter(hasMemories)
  if (dreams.length > 0 && dreams.length === listed.length) {
    return [t(listed.every(s => s.scope.kind === 'global') ? 'checkup.status.all.dreamsGlobal' : 'checkup.status.all.dreamsEverywhere')]
  }
  const frequency = view.defaultFrequency
  const names = (list: typeof own) => list.map(s => scopeLabel(s.scope, t)).join(t('checkup.status.listSep'))
  const hasGlobal = (list: typeof own) => list.some(s => s.scope.kind === 'global')
  const parts: string[] = []
  if (own.length > 0 && own.length <= NAMED_LIMIT) {
    parts.push(frequency === 'manual'
      ? t('checkup.status.all.manualOwn', { names: names(own) })
      : t('checkup.status.all.autoOwn', { frequency: frequencyText(frequency, t), names: names(own) }))
  } else if (own.length > 0 || dreams.length > 0) {
    parts.push(frequency === 'manual' ? t('checkup.status.all.manualBare') : t('checkup.status.all.autoBare', { frequency: frequencyText(frequency, t) }))
    if (own.length > 0) parts.push(t(hasGlobal(own) ? 'checkup.status.all.ownCountScopes' : 'checkup.status.all.ownCount', { n: formatNumber(own.length) }))
  } else if (frequency !== 'manual') {
    parts.push(t('checkup.status.all.auto', { frequency: frequencyText(frequency, t) }))
  }
  if (dreams.length > 0 && dreams.length <= NAMED_LIMIT) parts.push(t('checkup.status.all.dreams', { names: names(dreams) }))
  else if (dreams.length > 0) parts.push(t(hasGlobal(dreams) ? 'checkup.status.all.dreamsCountScopes' : 'checkup.status.all.dreamsCount', { n: formatNumber(dreams.length) }))
  return parts
}
