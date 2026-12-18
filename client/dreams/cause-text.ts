import type { DreamsCause } from '../../src/gui/contract.ts'
import { HOST_CODE_CAUSE } from '../checkup/cause.ts'
import type { Translate } from '../i18n.tsx'

/**
 * 记忆梦境没做完、模型用不了的原因写成一句短语，嵌进概览卡小字和运行记录的句子里。原话（message）不进正文，由调用方放进悬停。
 * 按顺序取：宿主错误码（和体检同一张表）；模型选择读不出；模型调用出错；解析不出模型；其余一律「运行出错」。
 * 不用体检的 causeText：它对认不出的 kind 写「体检出错」，放在梦境里说错了。
 */
export function dreamsCauseText(cause: DreamsCause, t: Translate): string {
  const byHostCode = cause.hostCode === undefined ? undefined : HOST_CODE_CAUSE[cause.hostCode]
  if (byHostCode !== undefined) return t(byHostCode)
  if (cause.code === 'selection-unreadable') return t('checkup.cause.selectionUnreadable')
  if (cause.kind === 'model-error') return t('checkup.cause.modelError')
  if (cause.kind === 'no-model') return t('checkup.cause.noDefaultModel')
  return t('dreams.cause.error')
}
