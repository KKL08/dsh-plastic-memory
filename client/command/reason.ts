/**
 * 失败原因按界面语言写成一句：有本地文案的写本地文案，只有服务端原话的在中文界面照写，英文界面换成通用说法、原话进悬停提示。
 */
import type { GuiErrorCode } from '../../src/gui/contract.ts'
import type { ExecutionResult } from '../gateway.ts'
import type { Translate } from '../i18n.tsx'
import { NOT_RUN_KEYS, serverReasonKey, type Failure } from './protocol.ts'

/** 界面上的一句失败原因。title 是放进悬停提示的服务端原话，text 已经是原话时没有。 */
export interface ReasonText { text: string; title?: string }

/** 服务端原话按界面语言写成一句。 */
export function serverReason(code: GuiErrorCode, detail: string | undefined, t: Translate): ReasonText {
  const raw = detail ?? code
  const key = serverReasonKey(code, detail)
  const text = key === undefined ? raw : t(key, { detail: raw })
  if (detail === undefined || text === raw) return { text }
  // 通用的那一句说不出原因，原话在悬停里时指给用户看
  return { text: key === 'command.reason.failed' ? t('command.reason.failedHover', { detail: raw }) : text, title: raw }
}

/** 读取类命令没做成的原因：什么都没执行的写本地文案，其余写服务端原话。 */
export const readFailure = (r: Extract<ExecutionResult, { ok: false }>, t: Translate): ReasonText =>
  r.notRun !== undefined ? { text: t(NOT_RUN_KEYS[r.notRun]) } : serverReason(r.code, r.detail, t)

/** 一个失败按界面语言写成的一句。 */
export function failureReason(failure: Failure, t: Translate): ReasonText {
  if (failure.isLocalized) return { text: t(failure.detail, failure.params) }
  if (failure.code === undefined) return { text: failure.detail }
  // 服务端没给原话时 detail 是结果码
  return serverReason(failure.code, failure.detail === failure.code ? undefined : failure.detail, t)
}
