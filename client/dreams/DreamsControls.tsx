/**
 * 记忆梦境视图顶部：控件行（记忆梦境菜单，回看补记收在里面；立即运行）和状态块。
 * - 菜单同自动体检菜单（TitleControls 的 ScopeMenu）：项目和全局记忆第一项「跟随默认（开 / 关）」，总览列出单独设置了的范围、能改回跟随。
 *   选了立即发 set-dreams / set-session-review，服务端重写体检视图后各窗口一起变；没存上、连接断了结果不明时按钮旁各写一句，值仍按视图。
 *   回看补记只在项目和总览上；梦境有效值关着时照样能设，节里写明梦境打开后才回看。项目里这一节末尾是「选择读哪些会话」，打开 ReviewSessions 弹层。
 * - 立即运行只在项目和全局、梦境没关时有（关着时不给）；体检在配置文件里关了置灰。有会话在跑时服务端不运行、回 sessions-running，
 *   原位问一句，「仍然运行」带 force 重发。命令状态和没运行时那句原因由记忆页按范围记（useRunNowState），切范围、切视图再回来，
 *   在途的仍算在途，原因照样显示。
 * - 排队中：本窗口在这个范围点的立即运行还在途、这个范围自己没在跑、视图里另有范围在跑（一个进程一次只跑一个范围）。
 *   按钮写「排队中…」并禁用，状态块第一行换成排队说明，点名视图里第一个在跑的范围。一律按这三条现推，命令一回来就复原。
 * - 状态块只放信息：设置读不到时一律写读不到，不当成关、0。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { checkupKey, dreamsFailureClass, sameScope, type CheckupView, type DreamsCause, type DreamsOverview, type MemoryCommand, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { isOutcomeUnknown } from '../command/protocol.ts'
import { useCommandRunner, type CommandRunner } from '../command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type PageScope } from '../nav.ts'
import { MenuOption, OwnList, ScopeMenu } from '../checkup/TitleControls.tsx'
import { Button } from '../ui/Button.tsx'
import { isCapped, type DreamsSetting } from './report.ts'
import { dreamsCauseText } from './cause-text.ts'
import { ReviewSessions } from './ReviewSessions.tsx'
import { Icon } from '../ui/Icon.tsx'

type Switch = 'dreams' | 'review'

/**
 * 立即运行在记忆页这一层的状态，按范围键（checkupKey）记：命令在不在途（runner），和这次回 not-due 时那句原因（notes）。
 * 原因是正常没运行的说明，不是失败，所以不走 runner 的失败反馈；下次点立即运行时清掉。
 */
export interface RunNowState {
  runner: CommandRunner
  notes: ReadonlyMap<string, string>
  setNote: (key: string, note: string | undefined) => void
}

export function useRunNowState(session: BorrowedSession): RunNowState {
  const runner = useCommandRunner(session)
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map())
  const setNote = (key: string, note: string | undefined) => {
    setNotes((prev) => {
      const next = new Map(prev)
      if (note === undefined) next.delete(key)
      else next.set(key, note)
      return next
    })
  }
  return { runner, notes, setNote }
}

export function DreamsControls({ scope, session, view, setting, isGovernanceEnabled, now, runNow, onRan }: {
  scope: PageScope
  session: BorrowedSession
  view: CheckupView | undefined
  setting: DreamsSetting
  isGovernanceEnabled: boolean
  now: number
  /** 立即运行的状态：记忆页这一层建（useRunNowState）。 */
  runNow: RunNowState
  /** 立即运行做成了（含没运行的结果）：重取报告；这次运行有批次条目时带上它的 id。 */
  onRan: (entryId?: string) => void
}) {
  const t = useT()
  const queued = scope.kind === 'all' || runNow.runner.stateOf(checkupKey(scope)).kind !== 'busy' ? undefined : queuedText(t, view, scope, setting)
  return (
    <>
      <div className="pm-dreams-controls">
        <DreamsMenu scope={scope} session={session} view={view} setting={setting} />
        {scope.kind === 'all' || (setting.kind === 'ready' && !setting.enabled)
          ? null
          : <RunNow key={checkupKey(scope)} scope={scope} setting={setting} isGovernanceEnabled={isGovernanceEnabled} state={runNow} queued={queued} onRan={onRan} />}
      </div>
      <StatusBlock scope={scope} setting={setting} isGovernanceEnabled={isGovernanceEnabled} queued={queued} now={now} />
    </>
  )
}

/**
 * 立即运行的命令在途时的排队说明：这个范围自己没在跑、视图里另有范围在跑时，点名视图里第一个在跑的（全局在前、项目按路径）；
 * 不是排队中为 undefined。
 */
function queuedText(t: Translate, view: CheckupView | undefined, scope: Exclude<PageScope, { kind: 'all' }>, setting: DreamsSetting): string | undefined {
  if (setting.kind === 'ready' && setting.run?.state === 'running') return undefined
  const ahead = view?.scopes.find(s => !sameScope(s.scope, scope) && s.dreams?.run.state === 'running')?.scope
  if (ahead === undefined) return undefined
  return ahead.kind === 'global' ? t('dreams.status.queued.global') : t('dreams.status.queued.workspace', { name: scopeLabel(ahead, t) })
}

const valueText = (t: Translate, isOn: boolean) => t(isOn ? 'dreams.value.on' : 'dreams.value.off')

function menuTitle(t: Translate, scope: PageScope): string {
  return scope.kind === 'all' ? t('dreams.menu.title.all') : scope.kind === 'global' ? t('dreams.menu.title.global') : t('dreams.menu.title.workspace', { name: baseName(scope.workspacePath) })
}

/**
 * 记忆梦境菜单：上半是梦境开关，下半「回看补记」一节（补记是梦境运行里的一步，全局记忆没有会话，不给）。
 * 两节各自「跟随默认 / 开 / 关」；总览里两节各列单独设置了的范围。梦境有效值关着时补记照样能设，节里写明梦境打开后才回看。
 */
function DreamsMenu({ scope, session, view, setting }: { scope: PageScope; session: BorrowedSession; view: CheckupView | undefined; setting: DreamsSetting }) {
  const t = useT()
  const gateway = useGateway()
  const menuId = useId()
  /** 上次保存没成功时按钮旁那一句（没存上，或连接断了、结果不明）。 */
  const [note, setNote] = useState<LocaleKey>()
  const isAll = scope.kind === 'all'
  const hasReview = scope.kind !== 'global'
  const [isPicking, setPicking] = useState(false)
  const ready = setting.kind === 'ready' ? setting : undefined
  const current = (kind: Switch) => kind === 'dreams'
    ? (ready === undefined ? undefined : { enabled: ready.enabled, isOwn: ready.isOwn })
    : ready?.review
  const dreams = current('dreams')
  const dreamsValue = dreams === undefined ? t('dreams.value.unreadable') : valueText(t, dreams.enabled)
  const value = hasReview && dreams?.enabled === true && ready?.review?.enabled === true ? t('dreams.menu.withReview', { value: dreamsValue }) : dreamsValue
  const title = menuTitle(t, scope)
  const isFollowing = (kind: Switch) => { const c = current(kind); return c !== undefined && !isAll && !c.isOwn }
  const aria = t(isFollowing('dreams') ? 'dreams.menu.aria.follow' : 'dreams.menu.aria', { title, value })
  const owned = (kind: Switch) => !isAll || view === undefined || ready === undefined
    ? []
    : view.scopes.flatMap((s) => {
      const own = kind === 'dreams' ? s.dreams : s.dreams?.sessionReview
      return own?.isOwn === true ? [{ scope: s.scope, label: t('checkup.auto.own.row', { name: scopeLabel(s.scope, t), value: valueText(t, own.enabled) }) }] : []
    })

  const send = (kind: Switch, target: PageScope, enabled: boolean | 'follow') => {
    if (session.kind !== 'ready') return
    const command: MemoryCommand = kind === 'dreams'
      ? { cmd: 'set-dreams', scope: target, enabled }
      : { cmd: 'set-session-review', scope: target, enabled }
    void gateway.execute(session.sessionId, command).then((r) => { setNote(r.ok ? undefined : isOutcomeUnknown(r) ? 'command.outcomeUnknown' : 'dreams.menu.saveFailed') })
  }
  const isChecked = (kind: Switch, choice: boolean | 'follow') => {
    const c = current(kind)
    return c !== undefined && (choice === 'follow' ? isFollowing(kind) : (isAll || c.isOwn) && c.enabled === choice)
  }

  const reviewState = ready?.review === undefined ? 'unknown' : ready.review.enabled ? 'on' : 'off'
  return (
    <>
    <ScopeMenu
      label={t('dreams.menu.dreams')}
      value={value}
      aria={aria}
      title={title}
      foot={t(isAll ? 'dreams.menu.foot.all' : 'dreams.menu.foot')}
      failedNote={note === undefined ? undefined : t(note)}
      align="start"
      onClose={() => { setNote(undefined) }}
    >
      {({ close }) => {
        const section = (kind: Switch) => {
          const defaultOn = ready === undefined ? undefined : kind === 'dreams' ? ready.overview.defaultEnabled : ready.overview.defaultSessionReview
          const option = (choice: boolean | 'follow', name: string, hint: string) => (
            <MenuOption key={String(choice)} id={`${menuId}-${kind}-${String(choice)}`} name={name} hint={hint} isChecked={isChecked(kind, choice)} onChoose={() => { close(true); send(kind, scope, choice) }} />
          )
          const rows = owned(kind)
          return (
            <>
              {isAll ? null : option('follow', t('dreams.menu.follow', { value: defaultOn === undefined ? t('dreams.value.unreadable') : valueText(t, defaultOn) }), t('dreams.menu.follow.hint'))}
              {option(true, t('dreams.value.on'), t(kind === 'dreams' ? 'dreams.menu.on.hint' : 'dreams.menu.reviewOn.hint'))}
              {option(false, t('dreams.value.off'), t(kind === 'dreams' ? 'dreams.menu.off.hint' : 'dreams.menu.reviewOff.hint'))}
              {rows.length > 0
                ? <OwnList title={t('checkup.auto.own.title')} rows={rows} onUnfollow={(target: Scope) => { close(true); send(kind, target, 'follow') }} />
                : null}
            </>
          )
        }
        return (
          <>
            <div role="group" aria-label={t('dreams.menu.dreams')}>{section('dreams')}</div>
            {hasReview
              ? (
                <div role="group" aria-labelledby={`${menuId}-review`} aria-describedby={`${menuId}-review-note`} className="pm-dreams-review">
                  <p id={`${menuId}-review`} className="pm-dreams-review-title">{t('dreams.menu.review')}</p>
                  <p id={`${menuId}-review-note`} className="pm-dreams-review-note">
                    {t(isAll ? 'dreams.menu.reviewFoot.all' : 'dreams.menu.reviewFoot')}
                    {dreams !== undefined && !dreams.enabled ? <strong className="pm-dreams-review-off">{t('dreams.review.notEffective')}</strong> : null}
                  </p>
                  {section('review')}
                  {scope.kind === 'workspace'
                    ? (
                      <button type="button" role="menuitem" tabIndex={-1} data-menu-item="" className="pm-dreams-review-pick" onClick={() => { close(true); setPicking(true) }}>
                        <span>{t('dreams.sessions.open')}</span>
                        <Icon name="chevronRight" size={14} />
                      </button>
                    )
                    : null}
                </div>
              )
              : null}
          </>
        )
      }}
    </ScopeMenu>
    {isPicking && scope.kind === 'workspace' && session.kind === 'ready'
      ? <ReviewSessions workspacePath={scope.workspacePath} session={session} reviewState={reviewState} onClose={() => { setPicking(false) }} />
      : null}
    </>
  )
}

/** run-dreams 失败时的本地说法：busy、体检关了；其余照原话。 */
const RUN_FAILURE: Partial<Record<string, LocaleKey>> = { 'busy': 'dreams.run.busy', 'governance-disabled': 'dreams.status.governanceOff' }

function RunNow({ scope, setting, isGovernanceEnabled, state, queued, onRan }: {
  scope: Exclude<PageScope, { kind: 'all' }>
  setting: DreamsSetting
  isGovernanceEnabled: boolean
  state: RunNowState
  /** 排队说明；不在排队时为 undefined。 */
  queued: string | undefined
  onRan: (entryId?: string) => void
}) {
  const t = useT()
  const { runner, notes, setNote } = state
  const key = checkupKey(scope)
  const note = notes.get(key)
  const [isConfirming, setConfirming] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const isFocusingButton = useRef(false)
  useEffect(() => {
    if (!isFocusingButton.current || isConfirming) return
    isFocusingButton.current = false
    root.current?.querySelector<HTMLButtonElement>('.pm-run')?.focus()
  })
  const isRunning = runner.stateOf(key).kind === 'busy' || (setting.kind === 'ready' && setting.run?.state === 'running')
  const run = (force: boolean) => {
    setConfirming(false)
    setNote(key, undefined)
    runner.run(key, { cmd: 'run-dreams', scope, ...(force ? { force: true as const } : {}) }, {
      onOk: (result) => {
        const kind = result.dreams?.kind
        if (kind === 'sessions-running') { setConfirming(true); return }
        // 记在页面层：排队时切走再回来，按钮换了实例，原因照样显示
        if (kind === 'not-due') {
          setNote(key, setting.kind === 'ready' && isCapped(setting.overview)
            ? t('dreams.status.week.capped', { cap: formatNumber(setting.overview.weekCap) })
            : t('dreams.run.notDue.incomplete'))
        }
        onRan(result.decisionId)
      },
      onFailed: (failure) => {
        const localeKey = failure.code === undefined ? undefined : RUN_FAILURE[failure.code]
        return localeKey === undefined ? false : { kind: 'failed', ...(failure.code !== undefined ? { code: failure.code } : {}), detail: localeKey, isLocalized: true }
      },
    })
  }
  return (
    <div ref={root} className="pm-dreams-run">
      <Button
        className="pm-run"
        unavailable={!isGovernanceEnabled ? t('dreams.run.offHint') : queued ?? (isRunning ? t('dreams.run.running') : runner.unavailable(key))}
        onClick={() => { run(false) }}
      >
        {queued !== undefined ? t('dreams.run.queued') : isRunning ? t('dreams.run.running') : t('dreams.run')}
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
      <CommandFeedback runner={runner} id={key} />
    </div>
  )
}

/** 没做完时状态块用哪一句：凭据类告诉用户补好凭据再立即运行，提供方已不在的要重新配提供方或换模型；其余照旧等下次自动重试。 */
function failedKey(cause: DreamsCause): LocaleKey {
  if (dreamsFailureClass(cause) !== 'credential') return 'dreams.status.failed.cause'
  return cause.hostCode === 'NO_ADAPTER' ? 'dreams.status.failed.noAdapter' : 'dreams.status.failed.credential'
}

function StatusBlock({ scope, setting, isGovernanceEnabled, queued, now }: { scope: PageScope; setting: DreamsSetting; isGovernanceEnabled: boolean; queued: string | undefined; now: number }) {
  const t = useT()
  const lines: string[] = []
  // 第一行的悬停：没做完、模型用不了时的原话（已遮盖），没有原话时是原因码
  let title: string | undefined
  if (setting.kind === 'unreadable') {
    lines.push(t('dreams.status.unreadable'))
  } else {
    const { run, overview } = setting
    const time = run?.at === undefined ? '' : formatDayTime(run.at, now, t)
    if (!isGovernanceEnabled) lines.push(t('dreams.status.governanceOff'))
    else if (scope.kind === 'all') lines.push(t(setting.enabled ? 'dreams.status.on.all' : 'dreams.status.off.all'))
    else if (!setting.enabled) lines.push(t('dreams.status.off'))
    else {
      // 排队说明占运行状态那一行的位置，后面几行照旧
      if (queued !== undefined) lines.push(queued)
      else switch (run?.state ?? 'never') {
        case 'never':
          lines.push(overview.minIntervalDays === undefined ? t('dreams.status.never.noDays') : t('dreams.status.never', { days: formatNumber(overview.minIntervalDays) }))
          break
        case 'running': lines.push(t('dreams.status.running')); break
        case 'completed':
          lines.push(t('dreams.status.completed', { time }) + (run?.usageTokens === undefined ? '' : t('dreams.status.usage', { n: formatNumber(run.usageTokens) })))
          break
        case 'yielded': lines.push(t('dreams.status.yielded', { time })); break
        case 'failed': {
          const n = formatNumber(run?.failureCount ?? 1)
          lines.push(run?.cause === undefined ? t('dreams.status.failed', { time, n }) : t(failedKey(run.cause), { time, n, cause: dreamsCauseText(run.cause, t) }))
          title = run?.cause?.message ?? run?.cause?.code
          break
        }
        case 'lost': lines.push(t('dreams.status.lost', { time })); break
        case 'model-unavailable':
          lines.push(run?.cause === undefined ? t('dreams.status.modelUnavailable') : t('dreams.status.modelUnavailable.cause', { cause: dreamsCauseText(run.cause, t) }))
          title = run?.cause?.message ?? run?.cause?.code
          break
        default: lines.push(t('dreams.status.unknown'))
      }
      if (run?.modelFallback !== undefined) lines.push(t(run.modelFallback.to === 'checkup' ? 'dreams.status.fallback.checkup' : 'dreams.status.fallback.default'))
      if (setting.hasReviewTail) lines.push(t('dreams.status.reviewTail'))
    }
    lines.push(weekUsageText(t, overview))
  }
  return (
    <section className="pm-dreams-status" aria-label={t('dreams.status.label')}>
      {lines.map((line, i) => <p key={i} className={i === 0 ? 'pm-dreams-status-line' : 'pm-dreams-status-line pm-dreams-status-soft'} title={i === 0 ? title : undefined}>{line}</p>)}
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
/* 按钮旁的提示长（连接中断的说明）时这一块收窄、提示折到按钮下面，不撑出横向滚动 */
.pm-dreams-controls > .pm-auto { flex: 0 1 auto; min-width: 0; max-width: 100%; justify-content: flex-start; }
.pm-dreams-run { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; margin-left: auto; }
.pm-dreams-run-confirm { max-width: 360px; }
.pm-dreams-review { margin-top: 4px; padding-top: 6px; border-top: .5px solid var(--pm-line); }
.pm-dreams-review-title { margin: 0; padding: 2px 8px; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-review-note { margin: 0; padding: 0 8px 4px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-review-off { display: block; font-weight: 600; color: var(--pm-text); }
.pm-dreams-review-pick {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; margin-top: 2px; padding: 6px 8px; border: 0;
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; font: inherit; font-size: 13px; line-height: 1.5; text-align: left; color: var(--pm-text); cursor: pointer;
}
.pm-dreams-review-pick:hover, .pm-dreams-review-pick:focus-visible { outline: none; background: var(--pm-hover); }
.pm-dreams-review-pick svg { color: var(--pm-text-2); }
.pm-dreams-status {
  display: flex; flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: var(--dsw-radius-md, 12px);
  background: var(--pm-bg-block);
}
.pm-dreams-status-line { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-status-soft { font-size: 12px; color: var(--pm-text-2); }
`
