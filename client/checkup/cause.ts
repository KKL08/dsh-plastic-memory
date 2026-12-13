/**
 * 体检没做成、模型用不了时的原因写成界面文案：体检结果、自动体检失败、建议卡、记忆梦境的原因共用一套说法。
 */
import type { CheckupCause } from '../../src/gui/contract.ts'
import type { Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'

/** 宿主错误码 → 原因（模型用不了的六个码见 gui/contract.ts 的 MODEL_UNAVAILABLE_HOST_CODES，其余是宿主模型调用的稳定错误码）。 */
export const HOST_CODE_CAUSE: Readonly<Record<string, LocaleKey>> = {
  ACCOUNT_SIGN_IN_REQUIRED: 'checkup.cause.signIn',
  ACCOUNT_TOKEN_INVALID: 'checkup.cause.tokenInvalid',
  MISSING_CREDENTIAL: 'checkup.cause.missingCredential',
  INVALID_CREDENTIAL: 'checkup.cause.invalidCredential',
  AUTH: 'checkup.cause.auth',
  NO_ADAPTER: 'checkup.cause.noAdapter',
  QUOTA: 'checkup.cause.quota',
  RATE_LIMIT: 'checkup.cause.rateLimit',
  TIMEOUT: 'checkup.cause.timeout',
  TRANSPORT: 'checkup.cause.transport',
  SERVER: 'checkup.cause.server',
  CONTEXT_WINDOW_EXCEEDED: 'checkup.cause.contextWindow',
}
const CAUSE_KIND = {
  'no-default-model': 'checkup.cause.noDefaultModel',
  'model-error': 'checkup.cause.modelError',
  'unparseable': 'checkup.cause.unparseable',
  'error': 'checkup.cause.error',
} as const satisfies Record<CheckupCause['kind'], LocaleKey>

/** 原因按插件自己的 code、宿主错误码、再按 kind 写成界面文案；宿主原话（message）不进正文，由调用方放进悬停提示。 */
export function causeText(cause: CheckupCause, t: Translate): string {
  if (cause.code === 'selection-unreadable') return t('checkup.cause.selectionUnreadable')
  const byCode = cause.hostCode === undefined ? undefined : HOST_CODE_CAUSE[cause.hostCode]
  return t(byCode ?? CAUSE_KIND[cause.kind])
}
