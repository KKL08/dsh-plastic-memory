/**
 * 没有工作区在用的项目：标题行右侧的「关联到工作区」和选工作区的弹框。列哪些工作区由服务端定（同一个文件夹的在前，再是以前用过它的，最后是自己还没有记忆的）。
 * 点「关联」弹框就收起、当场做，进行中和没做成都写在标题行；做成后视图重写、清单重取，这个项目不在清单里了，按钮随之消失。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { sameScope, type SwitchTarget, type UnlinkedProject } from '../src/gui/contract.ts'
import { CommandFeedback } from './command/confirm.tsx'
import { useCommandRunner } from './command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from './gateway.ts'
import { formatNumber, useT } from './i18n.tsx'
import type { PageScope } from './nav.ts'
import { shortFolder } from './path.ts'
import { projectOf } from './project-name.tsx'
import { memoryCountText } from './pending/project-switch.tsx'
import { Dialog } from './ui/controls.tsx'
import { Button } from './ui/Button.tsx'
import { PickList } from './ui/PickList.tsx'

/**
 * hook：这个范围是没有工作区在用的项目时给出它和能关联的工作区，否则为 undefined。清单按全库取一次，refreshKey 变了（视图重写）重取；
 * 只在选着项目时取，重取期间仍按上一份。
 */
export function useUnlinkedProject(session: BorrowedSession, scope: PageScope | undefined, refreshKey: number | undefined): UnlinkedProject | undefined {
  const gateway = useGateway()
  const [projects, setProjects] = useState<readonly UnlinkedProject[]>([])
  const isProject = scope?.kind === 'workspace'
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  useEffect(() => {
    const id = sessionRef.current
    if (id === undefined || !isProject) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'list-unlinked-projects' }).then((r) => {
      if (isCurrent && r.ok) setProjects(r.unlinkedProjects ?? [])
    })
    return () => { isCurrent = false }
  }, [isProject, refreshKey, sessionId !== undefined])
  return isProject ? projects.find(p => sameScope({ kind: 'workspace', workspacePath: p.projectKey }, scope)) : undefined
}

export function LinkWorkspace({ project, session, children }: {
  project: UnlinkedProject
  session: BorrowedSession
  /** 按钮左边的内容（记忆条数）。 */
  children: ReactNode
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const [isOpen, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const link = ({ workspaceId }: SwitchTarget) => {
    // 焦点先回到按钮再收弹框：做成后按钮消失，焦点就近落在记忆页里（keepFocusInPlace）
    root.current!.querySelector('button')!.focus()
    setOpen(false)
    runner.run('link', { cmd: 'switch-project', workspaceId, projectKey: project.projectKey })
  }
  return (
    <>
      <div ref={root} className="pm-head-end">
        {children}
        <Button size="sm" unavailable={runner.unavailable('link')} onClick={() => { setOpen(true) }}>{t('link.open')}</Button>
      </div>
      <CommandFeedback runner={runner} id="link" />
      {isOpen ? <LinkDialog workspaces={project.workspaces} onClose={() => { setOpen(false) }} onLink={link} /> : null}
    </>
  )
}

function LinkDialog({ workspaces, onClose, onLink }: { workspaces: readonly SwitchTarget[]; onClose: () => void; onLink: (workspace: SwitchTarget) => void }) {
  const t = useT()
  const [picked, setPicked] = useState(() => (workspaces.find(w => w.isSameFolder) ?? workspaces.find(w => w.hasUsed))?.workspaceId)
  const chosen = workspaces.find(w => w.workspaceId === picked)
  const title = t('link.title')
  return (
    <Dialog
      title={title}
      closeLabel={t('link.close')}
      onClose={onClose}
      footer={(
        <>
          {/* 和别的工作区共用的那份还有人在用，不会移走 */}
          {chosen !== undefined && chosen.memoryCount > 0 && !chosen.isShared
            ? <p className="pm-link-moves">{t(chosen.memoryCount === 1 ? 'link.moves.one' : 'link.moves', { n: formatNumber(chosen.memoryCount) })}</p>
            : null}
          <Button onClick={onClose}>{t('pending.cancel')}</Button>
          {workspaces.length === 0
            ? null
            : <Button variant="primary" unavailable={chosen === undefined ? t('link.pickFirst') : undefined} onClick={() => { onLink(chosen!) }}>{t('link.confirm')}</Button>}
        </>
      )}
    >
      {workspaces.length === 0
        ? <p className="pm-link-empty">{t('link.empty')}</p>
        : (
          <PickList
            label={title}
            options={workspaces.map(w => ({
              id: w.workspaceId, name: w.title, hint: w.isShared ? undefined : projectOf(w.projectKey, t).hint,
              badge: w.isSameFolder ? t('link.sameFolder') : w.hasUsed ? t('link.usedBefore') : undefined,
              count: w.memoryCount === 0 ? t('link.noMemories') : memoryCountText(w.memoryCount, t), lines: [shortFolder(w.folder)],
            }))}
            value={picked}
            onChange={setPicked}
          />
        )}
    </Dialog>
  )
}

export const linkWorkspaceCss = `
.pm-head-end { margin-left: auto; display: flex; align-items: center; gap: 12px; }
/* 没做成的原因另起一行 */
.pm-head > .pm-pending-error { flex: 1 0 100%; }
.pm-link-empty { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-link-moves { flex: 1; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
`
