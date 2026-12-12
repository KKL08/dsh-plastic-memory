/**
 * 记忆页的「记忆梦境」视图：控件行和状态块（DreamsControls）→ 等你看的稿（DraftCards）→ 运行记录（RunReport）。
 * 回看补记读哪些会话是设置，从梦境菜单里打开（见 DreamsControls），不占视图正文。
 * 开关、运行状态、用量取体检视图；报告和稿由记忆页现取（打开时、视图重写时、自己的命令做成后）。
 * 运行记录里点「有 N 份稿等你看」：跳到待处理，定位到待处理视图里这次运行排在第一的那份稿（按视图的先后，不另排）；视图里还没有它的稿就只跳到待处理。
 */
import { useState } from 'react'
import type { CheckupView } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import type { NavStore, PageScope } from '../nav.ts'
import { DreamsControls, type RunNowState } from './DreamsControls.tsx'
import { DraftCards } from './DraftCards.tsx'
import { RunReport } from './RunReport.tsx'
import { dreamsSetting, type DreamsReportHandle } from './report.ts'

export function DreamsTab({ scope, session, nav, checkups, isGovernanceEnabled, report, runNow, now = Date.now() }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  checkups: CheckupView | undefined
  isGovernanceEnabled: boolean
  report: DreamsReportHandle
  /** 立即运行的状态，记忆页这一层建（见 DreamsControls 的 useRunNowState）。 */
  runNow: RunNowState
  now?: number
}) {
  const setting = dreamsSetting(checkups, scope)
  const pending = useGateway().useView(session, 'pending')
  const showDrafts = (entryId: string) => {
    const first = pending.status === 'ready' ? pending.data.items.find(i => i.kind === 'dreams-draft' && i.ref.decisionId === entryId) : undefined
    nav.update({ view: 'todo', ...(first?.kind === 'dreams-draft' ? { draft: first.ref } : {}) })
  }
  // 立即运行做完的那次：运行记录展开并滚到它
  const [focus, setFocus] = useState<{ entryId: string; nonce: number }>()
  return (
    <div className="pm-dreams">
      <DreamsControls
        scope={scope}
        session={session}
        view={checkups}
        setting={setting}
        isGovernanceEnabled={isGovernanceEnabled}
        now={now}
        runNow={runNow}
        onRan={(entryId) => {
          if (entryId !== undefined) setFocus(prev => ({ entryId, nonce: (prev?.nonce ?? 0) + 1 }))
          report.reload()
        }}
      />
      {report.load.kind === 'ready' ? <DraftCards scope={scope} session={session} nav={nav} report={report.load.report} now={now} onChanged={report.reload} /> : null}
      <RunReport scope={scope} session={session} load={report.load} isOff={setting.kind === 'ready' && !setting.enabled} focus={focus} now={now} onChanged={report.reload} onShowDrafts={showDrafts} />
    </div>
  )
}

export const dreamsTabCss = `
.pm-dreams { display: flex; flex-direction: column; gap: 24px; }
.pm-dreams-block { display: flex; flex-direction: column; gap: 12px; }
.pm-dreams-block-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.pm-dreams-block-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-block-sub { flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
