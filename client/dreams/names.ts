/**
 * 记忆梦境里各处写记忆名、会话名的说法，运行记录和待处理里的梦境稿共用：读不到名字时，在运行所在的范围里写「一条已不在的记忆」，
 * 在别的范围写名字读不到、在哪（不借名称表里同 id 那条的名字）。
 */
import { sameScope, type DreamsRunReport, type Scope } from '../../src/gui/contract.ts'
import type { Translate } from '../i18n.tsx'
import { projectLabel } from '../project-name.tsx'

/** 报告里记忆的名称；找不到写「一条已不在的记忆」。 */
export const nameOf = (t: Translate, run: DreamsRunReport, memoryId: string | undefined) =>
  (memoryId === undefined ? undefined : run.names[memoryId]) ?? t('dreams.runs.gone')

/** 一条记忆的名字：读到了用它；读不到时，在运行所在的范围（run）里写「一条已不在的记忆」，在别的范围写名字读不到、在哪。 */
export function nameIn(t: Translate, run: Scope, at: { scope: Scope; name?: string | undefined }): string {
  if (at.name !== undefined) return at.name
  if (sameScope(at.scope, run)) return t('dreams.runs.gone')
  return at.scope.kind === 'global' ? t('dreams.runs.nameUnreadable.global') : t('dreams.runs.nameUnreadable.workspace', { scope: projectLabel(at.scope.workspacePath, t) })
}

/**
 * 运行报告里一条记忆的名字，按它所在的范围：报告带了名字用它；没带时只有它就在这次运行的范围里（名称表按这个范围取的）才查名称表，
 * 别的范围的同 nameIn。
 */
export function scopedName(t: Translate, run: DreamsRunReport, memoryId: string | undefined, scope: Scope | undefined, name: string | undefined): string {
  if (name !== undefined) return name
  if (scope === undefined || sameScope(scope, run.scope)) return nameOf(t, run, memoryId)
  return nameIn(t, run.scope, { scope })
}

/** 会话的显示名：标题，没有时「未命名会话」加 id 前 8 位。 */
export function sessionTitle(t: Translate, run: DreamsRunReport, sessionId: string): string {
  return run.review?.sessions.find(s => s.sessionId === sessionId)?.title ?? t('dreams.review.untitled', { id: sessionId.slice(0, 8) })
}
