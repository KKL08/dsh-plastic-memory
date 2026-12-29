import { maskDiagnostic } from './secrets.ts'

type ModelError =
  | { kind: 'model-error'; hostCode: 'AUTH'; message?: never }
  | { kind: 'model-error'; hostCode?: string; message: string }

/** 抛出的错误自带的错误码（宿主适配层挂在 code 上的字符串），没有为 undefined。 */
function errorCode(err: unknown): string | undefined {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** 鉴权错误可能只回显部分凭据，整句丢弃；其余错误遮掉凭据后保留原话。 */
export function modelError(err: unknown): ModelError {
  const hostCode = errorCode(err)
  if (hostCode === 'AUTH') return { kind: 'model-error', hostCode }
  return { kind: 'model-error', ...(hostCode !== undefined ? { hostCode } : {}), message: maskDiagnostic(err instanceof Error ? err.message : String(err)) }
}

/** 只调用一次，取消也归为调用失败。回复的解析和重问由调用方决定。 */
export async function askModel(complete: () => Promise<string>) {
  try {
    return { ok: true, raw: await complete() } as const
  } catch (error) {
    const cause = modelError(error)
    return { ok: false, cause, detail: cause.message ?? cause.hostCode } as const
  }
}
