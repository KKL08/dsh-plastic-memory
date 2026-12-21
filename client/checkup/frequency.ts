/**
 * 自动体检频率的叫法。
 */
import type { AutoCheckupFrequency } from '../../src/gui/contract.ts'
import { formatNumber, type Translate } from '../i18n.tsx'

/** 频率的叫法：仅手动 / 每天 / 每 N 天。 */
export function frequencyText(frequency: AutoCheckupFrequency, t: Translate): string {
  return frequency === 'manual' ? t('checkup.auto.manual') : frequency === 1 ? t('checkup.auto.daily') : t('checkup.auto.days', { n: formatNumber(frequency) })
}
