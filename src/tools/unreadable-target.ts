import type { CheckedLocate, UnreadPlace } from '../storage/table.ts'

/** 要删的一条没有删，因为读不出它。reason 为 unidentified 时读不出的是认不出是谁的文件，说不准它还在不在。text 给人看，已带句末标点。 */
export interface UnreadableTarget {
  readonly id: string
  readonly reason: UnreadPlace['reason']
  readonly text: string
}

/** 几处读不出里最能说明这一条的那种；都读得出为 undefined。 */
const mainReason = (unread: readonly UnreadPlace[]) =>
  (['same-id', 'unlisted', 'unidentified'] as const).find(reason => unread.some(u => u.reason === reason))

/** 没找到在用的一份时，哪些读不出的地方挡住「已经没有它」这个结论。已找到删除的那份时，认不出是谁的文件不算。 */
const blocking = ({ value, unread }: CheckedLocate<unknown>) => (value === undefined ? unread : unread.filter(u => u.reason !== 'unidentified'))

const unsure = (id: string, what: '文件' | '目录') => `有记忆${what}读不出，无法确认 ${id} 是否还在。`

/**
 * 按 id 没定位到在用的一份：是读不出还是确实没有，后者返回 undefined。
 * isScoped：指明了在哪一层找。没指明的，列不出的可能是任何一个项目的目录，不说成它所在的目录。
 */
export function unreadableTarget(id: string, found: CheckedLocate<unknown>, isScoped: boolean): UnreadableTarget | undefined {
  const reason = mainReason(blocking(found))
  if (reason === undefined) return undefined
  const text = reason === 'same-id' ? `记忆 ${id} 的文件读不出，这次没有删除，原文可能仍在。请检查文件后重试。`
    : reason === 'unidentified' ? `${unsure(id, '文件')}这次没有删除。`
      : isScoped ? `记忆 ${id} 所在的目录读不出，这次没有删除，原文可能仍在。请检查目录后重试。` : `${unsure(id, '目录')}这次没有删除。请检查目录后重试。`
  return { id, reason, text }
}

/** 先前读到过、动手删的那次定位却没找到：unread 是那次定位读不出的地方，filePath 是先前读到的文件。读得出、确实没了的返回 undefined。 */
export function unreadableAtDelete(id: string, unread: readonly UnreadPlace[], filePath: string | undefined): UnreadableTarget | undefined {
  const reason = mainReason(unread)
  if (reason === undefined) return undefined
  const isOther = reason === 'unidentified' && !unread.some(u => u.path === filePath)
  return { id, reason, text: isOther ? `${unsure(id, '文件')}这次没有删除。` : `删除前重新读取记忆 ${id} 失败，这次没有删除，原文可能仍在。` }
}

/** 从最近删除恢复时没定位到它：读不出的说读不出，确实没有的返回 undefined。 */
export function unreadableForRestore(id: string, found: CheckedLocate<unknown>): string | undefined {
  const reason = mainReason(blocking(found))
  if (reason === undefined) return undefined
  return reason === 'unidentified' ? `${unsure(id, '文件')}这次没有恢复。` : restoreBlocked(id)
}

export const restoreBlocked = (id: string): string => `记忆 ${id} 的文件或所在目录读不出，这次没有恢复。`
