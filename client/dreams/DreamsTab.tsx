/**
 * 记忆页的「记忆梦境」视图：控件行和状态块（DreamsControls）→ 等你看的稿（DraftCards）→ 运行记录（RunReport）→
 * 回看补记读哪些会话（ReviewSessions，只在项目；「全部」写一行去各项目设置）。全局没有回看补记。
 * 开关、运行状态、用量取体检视图；报告和稿由记忆页现取（打开时、视图重写时、自己的命令做成后）。
 */
import { useState } from 'react'
import { RETENTION_MS, retentionDays, type CheckupView } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import type { NavStore, PageScope } from '../nav.ts'
import { DreamsControls } from './DreamsControls.tsx'
import { DraftCards } from './DraftCards.tsx'
import { RunReport } from './RunReport.tsx'
import { ReviewSessions } from './ReviewSessions.tsx'
import { useT } from '../i18n.tsx'
import { dreamsSetting, type DreamsReportHandle } from './report.ts'

export function DreamsTab({ scope, session, nav, checkups, isGovernanceEnabled, report, retentionMs, now = Date.now() }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  checkups: CheckupView | undefined
  isGovernanceEnabled: boolean
  report: DreamsReportHandle
  /** 配置的保留期（记忆查看视图带的；旧视图没有时按缺省）。 */
  retentionMs?: number | undefined
  now?: number
}) {
  const t = useT()
  const setting = dreamsSetting(checkups, scope)
  const days = retentionDays(retentionMs ?? RETENTION_MS)
  // 立即运行做完的那次：运行记录展开并滚到它
  const [focus, setFocus] = useState<{ entryId: string; nonce: number }>()
  const reviewState = setting.kind !== 'ready' || setting.review === undefined ? 'unknown' : setting.review.enabled ? 'on' : 'off'
  return (
    <div className="pm-dreams">
      <DreamsControls
        scope={scope}
        session={session}
        view={checkups}
        setting={setting}
        isGovernanceEnabled={isGovernanceEnabled}
        now={now}
        onRan={(entryId) => {
          if (entryId !== undefined) setFocus(prev => ({ entryId, nonce: (prev?.nonce ?? 0) + 1 }))
          report.reload()
        }}
      />
      {report.load.kind === 'ready' ? <DraftCards scope={scope} session={session} nav={nav} report={report.load.report} now={now} onChanged={report.reload} /> : null}
      <RunReport scope={scope} session={session} load={report.load} isOff={setting.kind === 'ready' && !setting.enabled} retentionDays={days} focus={focus} now={now} onChanged={report.reload} />
      {scope.kind === 'workspace'
        ? <ReviewSessions key={scope.workspacePath} workspacePath={scope.workspacePath} session={session} reviewState={reviewState} />
        : scope.kind === 'all' ? <p className="pm-dreams-note">{t('dreams.sessions.all')}</p> : null}
    </div>
  )
}

export const dreamsTabCss = `
.pm-dreams { display: flex; flex-direction: column; gap: 16px; }
.pm-dreams-block { display: flex; flex-direction: column; gap: 12px; }
.pm-dreams-block-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.pm-dreams-block-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-block-sub { flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
