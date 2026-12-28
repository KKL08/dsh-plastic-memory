import { inContextSeqsOf } from '../../src/hosts/dsh/cordis-session-reads.ts'

/**
 * 按 DSH 会话对象的形状，给出检索上下文里从会话上读来的几样，读法和适配器一样。
 * 会话对象给 undefined 时几样都是 undefined，用来把已有上下文改成拿不到会话。
 */
export function readsOf<H extends object | undefined>(handle: H) {
  const session: object | undefined = handle
  return {
    handle,
    cwd: (session as { header?: { cwd?: string } } | undefined)?.header?.cwd,
    inContextSeqs: session === undefined ? undefined : () => inContextSeqsOf(session),
  }
}
