/**
 * 记忆梦境视图顶部：控件行（梦境开关、回看补记开关两个菜单，立即运行）和状态块。
 * - 菜单同自动体检菜单（TitleControls 的 ScopeMenu）：项目和全局第一项「跟随全部（开 / 关）」，「全部」列出单独设置了的范围、能改回跟随。
 *   选了立即发 set-dreams / set-session-review，服务端重写体检视图后各窗口一起变；没存上时按钮旁写一句，值仍按视图。
 *   回看补记只在项目和「全部」上；梦境有效值关着时补记按钮变淡，悬停和读屏写只在梦境打开时生效。
 * - 立即运行只在项目和全局、梦境没关时有（关着时不给）；体检在配置文件里关了置灰。有会话在跑时服务端不运行、回 sessions-running，
 *   原位问一句，「仍然运行」带 force 重发。
 * - 状态块只放信息：设置读不到时一律写读不到，不当成关、0。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { checkupKey, type CheckupView, type DreamsOverview, type MemoryCommand, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { useCommandRunner } from '../command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type PageScope } from '../nav.ts'
import { MenuOption, OwnList, ScopeMenu } from '../checkup/TitleControls.tsx'
import { Button } from '../ui/Button.tsx'
import { isCapped, type DreamsSetting } from './report.ts'

type Switch = 'dreams' | 'review'

export function DreamsControls({ scope, session, view, setting, isGovernanceEnabled, now, onRan }: {
  scope: PageScope
  session: BorrowedSession
  view: CheckupView | undefined
  setting: DreamsSetting
  isGovernanceEnabled: boolean
  now: number
  /** 立即运行做成了（含没运行的结果）：重取报告；这次运行有批次条目时带上它的 id。 */
  onRan: (entryId?: string) => void
}) {
  return (
    <>
      <div className="pm-dreams-controls">
        <SwitchMenu kind="dreams" scope={scope} session={session} view={view} setting={setting} />
        {scope.kind === 'global' ? null : <SwitchMenu kind="review" scope={scope} session={session} view={view} setting={setting} />}
        {scope.kind === 'all' || (setting.kind === 'ready' && !setting.enabled)
          ? null
          : <RunNow key={checkupKey(scope)} scope={scope} session={session} setting={setting} isGovernanceEnabled={isGovernanceEnabled} onRan={onRan} />}
      </div>
      <StatusBlock scope={scope} setting={setting} isGovernanceEnabled={isGovernanceEnabled} now={now} />
    </>
  )
}

const valueText = (t: Translate, isOn: boolean) => t(isOn ? 'dreams.value.on' : 'dreams.value.off')

function menuTitle(t: Translate, kind: Switch, scope: PageScope): string {
  if (kind === 'review') return scope.kind === 'workspace' ? t('dreams.menu.reviewTitle.workspace', { name: baseName(scope.workspacePath) }) : t('dreams.menu.reviewTitle.all')
  return scope.kind === 'all' ? t('dreams.menu.title.all') : scope.kind === 'global' ? t('dreams.menu.title.global') : t('dreams.menu.title.workspace', { name: baseName(scope.workspacePath) })
}

function SwitchMenu({ kind, scope, session, view, setting }: { kind: Switch; scope: PageScope; session: BorrowedSession; view: CheckupView | undefined; setting: DreamsSetting }) {
  const t = useT()
  const gateway = useGateway()
  const menuId = useId()
  const [isFailed, setFailed] = useState(false)
  const isAll = scope.kind === 'all'
  const ready = setting.kind === 'ready' ? setting : undefined
  const current = kind === 'dreams'
    ? (ready === undefined ? undefined : { enabled: ready.enabled, isOwn: ready.isOwn })
    : ready?.review
  const defaultOn = ready === undefined ? undefined : kind === 'dreams' ? ready.overview.defaultEnabled : ready.overview.defaultSessionReview
  const value = current === undefined ? t('dreams.value.unreadable') : valueText(t, current.enabled)
  const title = menuTitle(t, kind, scope)
  const isFollowing = current !== undefined && !isAll && !current.isOwn
  const aria = t(isFollowing ? 'dreams.menu.aria.follow' : 'dreams.menu.aria', { title, value })
  // 回看补记只在梦境也开着时生效（有效值，界面不自己推）
  const dimNote = kind === 'review' && ready !== undefined && !ready.enabled
    ? t(isAll ? 'dreams.review.notEffective.all' : 'dreams.review.notEffective')
    : undefined
  const owned = !isAll || view === undefined || ready === undefined
    ? []
    : view.scopes.flatMap((s) => {
      const own = kind === 'dreams' ? s.dreams : s.dreams?.sessionReview
      return own?.isOwn === true ? [{ scope: s.scope, label: t('checkup.auto.own.row', { name: scopeLabel(s.scope, t), value: valueText(t, own.enabled) }) }] : []
    })

  const send = (target: PageScope, enabled: boolean | 'follow') => {
    if (session.kind !== 'ready') return
    const command: MemoryCommand = kind === 'dreams'
      ? { cmd: 'set-dreams', scope: target, enabled }
      : { cmd: 'set-session-review', scope: target, enabled }
    void gateway.execute(session.sessionId, command).then((r) => { setFailed(!r.ok) })
  }
  const isChecked = (choice: boolean | 'follow') => current !== undefined
    && (choice === 'follow' ? isFollowing : (isAll || current.isOwn) && current.enabled === choice)

  return (
    <ScopeMenu
      label={t(kind === 'dreams' ? 'dreams.menu.dreams' : 'dreams.menu.review')}
      value={value}
      aria={aria}
      title={title}
      foot={t(kind === 'dreams' ? 'dreams.menu.foot' : 'dreams.menu.reviewFoot')}
      failedNote={isFailed ? t('dreams.menu.saveFailed') : undefined}
      dimNote={dimNote}
      align="start"
      onClose={() => { setFailed(false) }}
    >
      {({ close }) => {
        const choose = (choice: boolean | 'follow') => { close(true); send(scope, choice) }
        const option = (choice: boolean | 'follow', name: string, hint: string) => (
          <MenuOption key={String(choice)} id={`${menuId}-${String(choice)}`} name={name} hint={hint} isChecked={isChecked(choice)} onChoose={() => { choose(choice) }} />
        )
        return (
          <>
            {isAll ? null : option('follow', t('dreams.menu.follow', { value: defaultOn === undefined ? t('dreams.value.unreadable') : valueText(t, defaultOn) }), t('dreams.menu.follow.hint'))}
            {option(true, t('dreams.value.on'), t(kind === 'dreams' ? 'dreams.menu.on.hint' : 'dreams.menu.reviewOn.hint'))}
            {option(false, t('dreams.value.off'), t(kind === 'dreams' ? 'dreams.menu.off.hint' : 'dreams.menu.reviewOff.hint'))}
            {owned.length > 0
              ? <OwnList title={t('checkup.auto.own.title')} rows={owned} onUnfollow={(target: Scope) => { close(true); send(target, 'follow') }} />
              : null}
          </>
        )
      }}
    </ScopeMenu>
  )
}

/** run-dreams 失败时的本地说法：busy、体检关了；其余照原话。 */
const RUN_FAILURE: Partial<Record<string, LocaleKey>> = { 'busy': 'dreams.run.busy', 'governance-disabled': 'dreams.status.governanceOff' }

function RunNow({ scope, session, setting, isGovernanceEnabled, onRan }: {
  scope: Exclude<PageScope, { kind: 'all' }>
  session: BorrowedSession
  setting: DreamsSetting
  isGovernanceEnabled: boolean
  onRan: (entryId?: string) => void
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const [isConfirming, setConfirming] = useState(false)
  const [note, setNote] = useState<string>()
  const root = useRef<HTMLDivElement>(null)
  const isFocusingButton = useRef(false)
  useEffect(() => {
    if (!isFocusingButton.current || isConfirming) return
    isFocusingButton.current = false
    root.current?.querySelector<HTMLButtonElement>('.pm-run')?.focus()
  })
  const isRunning = runner.stateOf('run').kind === 'busy' || (setting.kind === 'ready' && setting.run?.state === 'running')
  const run = (force: boolean) => {
    setConfirming(false)
    setNote(undefined)
    runner.run('run', { cmd: 'run-dreams', scope, ...(force ? { force: true as const } : {}) }, {
      onOk: (result) => {
        const kind = result.dreams?.kind
        if (kind === 'sessions-running') { setConfirming(true); return }
        if (kind === 'not-due') {
          setNote(setting.kind === 'ready' && isCapped(setting.overview)
            ? t('dreams.status.week.capped', { cap: formatNumber(setting.overview.weekCap) })
            : t('dreams.run.notDue.incomplete'))
        }
        onRan(result.decisionId)
      },
      onFailed: (failure) => {
        const key = failure.code === undefined ? undefined : RUN_FAILURE[failure.code]
        return key === undefined ? false : { kind: 'failed', ...(failure.code !== undefined ? { code: failure.code } : {}), detail: key, isLocalized: true }
      },
    })
  }
  return (
    <div ref={root} className="pm-dreams-run">
      <Button
        className="pm-run"
        unavailable={!isGovernanceEnabled ? t('dreams.run.offHint') : isRunning ? t('dreams.run.running') : runner.unavailable('run')}
        onClick={() => { run(false) }}
      >
        {isRunning ? t('dreams.run.running') : t('dreams.run')}
      </Button>
      {isConfirming
        ? (
          <div className="pm-pending-confirm pm-dreams-run-confirm" role="group" aria-label={t('dreams.run.confirm.label')}>
            <p className="pm-pending-text">{t('dreams.run.confirm.text')}</p>
            <div className="pm-pending-actions">
              <Button variant="ghost" autoFocus onClick={() => { isFocusingButton.current = true; setConfirming(false) }}>{t('dreams.run.confirm.cancel')}</Button>
              <Button onClick={() => { run(true) }}>{t('dreams.run.confirm.force')}</Button>
            </div>
          </div>
        )
        : null}
      {note !== undefined ? <p className="pm-pending-error" role="status">{note}</p> : null}
      <CommandFeedback runner={runner} id="run" />
    </div>
  )
}

function StatusBlock({ scope, setting, isGovernanceEnabled, now }: { scope: PageScope; setting: DreamsSetting; isGovernanceEnabled: boolean; now: number }) {
  const t = useT()
  const lines: string[] = []
  if (setting.kind === 'unreadable') {
    lines.push(t('dreams.status.unreadable'))
  } else {
    const { run, overview } = setting
    const time = run?.at === undefined ? '' : formatDayTime(run.at, now, t)
    if (!isGovernanceEnabled) lines.push(t('dreams.status.governanceOff'))
    else if (scope.kind === 'all') lines.push(t(setting.enabled ? 'dreams.status.on.all' : 'dreams.status.off.all'))
    else if (!setting.enabled) lines.push(t('dreams.status.off'))
    else {
      switch (run?.state ?? 'never') {
        case 'never':
          lines.push(overview.minIntervalDays === undefined ? t('dreams.status.never.noDays') : t('dreams.status.never', { days: formatNumber(overview.minIntervalDays) }))
          break
        case 'running': lines.push(t('dreams.status.running')); break
        case 'completed':
          lines.push(t('dreams.status.completed', { time }) + (run?.usageTokens === undefined ? '' : t('dreams.status.usage', { n: formatNumber(run.usageTokens) })))
          break
        case 'yielded': lines.push(t('dreams.status.yielded', { time })); break
        case 'failed': lines.push(t('dreams.status.failed', { time, n: formatNumber(run?.failureCount ?? 1) })); break
        case 'lost': lines.push(t('dreams.status.lost', { time })); break
        case 'model-unavailable': lines.push(t('dreams.status.modelUnavailable')); break
        default: lines.push(t('dreams.status.unknown'))
      }
      if (run?.modelFallback !== undefined) lines.push(t(run.modelFallback.to === 'checkup' ? 'dreams.status.fallback.checkup' : 'dreams.status.fallback.default'))
      if (setting.hasReviewTail) lines.push(t('dreams.status.reviewTail'))
    }
    lines.push(weekUsageText(t, overview))
  }
  return (
    <section className="pm-dreams-status" aria-label={t('dreams.status.label')}>
      {lines.map((line, i) => <p key={i} className={i === 0 ? 'pm-dreams-status-line' : 'pm-dreams-status-line pm-dreams-status-soft'}>{line}</p>)}
    </section>
  )
}

/** 本周用量一行（状态块和设置页共用）。 */
export function weekUsageText(t: Translate, overview: DreamsOverview): string {
  return isCapped(overview) ? t('dreams.status.week.capped', { cap: formatNumber(overview.weekCap) })
    : overview.weekCap === 0 ? t('dreams.status.week.noCap', { a: formatNumber(overview.weekTokens) })
      : t('dreams.status.week', { a: formatNumber(overview.weekTokens), cap: formatNumber(overview.weekCap) })
}

export const dreamsControlsCss = `
.pm-dreams-controls { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
.pm-dreams-controls > .pm-auto { flex: none; justify-content: flex-start; }
.pm-dreams-run { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; margin-left: auto; }
.pm-dreams-run-confirm { max-width: 360px; }
.pm-dreams-status {
  display: flex; flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: var(--dsw-radius-md, 12px);
  background: var(--pm-bg-block);
}
.pm-dreams-status-line { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-status-soft { font-size: 12px; color: var(--pm-text-2); }
`
