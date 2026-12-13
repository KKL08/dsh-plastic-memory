/**
 * 记忆梦境页的部件：立即运行、概览卡的状态格和小字、梦境设置、没开时的开启入口。
 * - 立即运行只在项目和全局、梦境开着时有；体检在配置文件里关了置灰。有会话在跑时服务端不运行、回 sessions-running，
 *   原位问一句，「仍然运行」带 force 重发。命令状态和没运行时那句原因由记忆页按范围记（useRunNowState），切范围、切视图再回来，
 *   在途的仍算在途，原因照样显示。
 * - 排队中：本窗口在这个范围点的立即运行还在途、这个范围自己没在跑、视图里另有范围在跑（一个进程一次只跑一个范围）。
 *   按钮写「排队中…」并禁用，概览卡小字换成排队说明，点名视图里第一个在跑的范围。一律按这三条现推，命令一回来就复原。
 * - 梦境设置：「记忆梦境」「回看补记」两个下拉（ScopeMenu），选了立即发 set-dreams / set-session-review，服务端重写体检视图后各窗口一起变。
 * - 设置读不到时一律写读不到，不当成关、0。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { checkupKey, dreamsFailureClass, sameScope, type CheckupView, type DreamsCause, type DreamsOverview, type MemoryCommand, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { isOutcomeUnknown } from '../command/protocol.ts'
import { useCommandRunner, type CommandRunner } from '../command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type PageScope } from '../nav.ts'
import { RunIcon } from '../checkup/RunCheckup.tsx'
import { MenuOption, OwnList } from '../checkup/ScopeMenu.tsx'
import { SettingLink, SettingRow } from '../checkup/SettingRow.tsx'
import { Button } from '../ui/Button.tsx'
import type { SummaryStat } from '../ui/SummaryCard.tsx'
import { isCapped, type DreamsSetting } from './report.ts'
import { dreamsCauseText } from './cause-text.ts'
import { ReviewSessions } from './ReviewSessions.tsx'

const DAY = 86_400_000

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

/**
 * 立即运行的命令在途时的排队说明：这个范围自己没在跑、视图里另有范围在跑时，点名视图里第一个在跑的（全局在前、项目按路径）；
 * 不是排队中（「全部」、命令不在途）为 undefined。
 */
export function queuedText(t: Translate, view: CheckupView | undefined, scope: PageScope, setting: DreamsSetting, runNow: RunNowState): string | undefined {
  if (scope.kind === 'all' || runNow.runner.stateOf(checkupKey(scope)).kind !== 'busy') return undefined
  if (setting.kind === 'ready' && setting.run?.state === 'running') return undefined
  const ahead = view?.scopes.find(s => !sameScope(s.scope, scope) && s.dreams?.run.state === 'running')?.scope
  if (ahead === undefined) return undefined
  return ahead.kind === 'global' ? t('dreams.status.queued.global') : t('dreams.status.queued.workspace', { name: scopeLabel(ahead, t) })
}

const valueText = (t: Translate, isOn: boolean) => t(isOn ? 'dreams.value.on' : 'dreams.value.off')

function menuTitle(t: Translate, kind: Switch, scope: PageScope): string {
  // 回看补记只在项目和「全部」上有
  if (kind === 'review') return scope.kind === 'all' ? t('dreams.menu.title.review.all') : t('dreams.menu.title.review.workspace', { name: scopeLabel(scope, t) })
  return scope.kind === 'all' ? t('dreams.menu.title.all') : scope.kind === 'global' ? t('dreams.menu.title.global') : t('dreams.menu.title.workspace', { name: baseName(scope.workspacePath) })
}

/**
 * 梦境设置：「记忆梦境」「回看补记」各一行加一个下拉，项目下第三行「选择读哪些会话」（打开 ReviewSessions）；全局记忆只有第一行
 * （补记读的是项目的会话）。两个下拉各自「跟随默认 / 开 / 关」，各发各的命令；「全部」设的是默认值，没有跟随项，
 * 下拉里列出单独设置了的范围、能改回跟随。梦境有效值关着时补记照样能设，行内写明梦境打开后才回看。
 * 没存上、连接断了结果不明时各自按钮旁写一句，值仍按视图。
 */
export function DreamsSettings({ scope, session, view, setting }: { scope: PageScope; session: BorrowedSession; view: CheckupView | undefined; setting: DreamsSetting }) {
  const t = useT()
  const [isPicking, setPicking] = useState(false)
  // 弹层关掉后焦点回到打开它的那一行
  const opener = useRef<HTMLButtonElement>(null)
  const ready = setting.kind === 'ready' ? setting : undefined
  const dreamsOn = ready?.enabled
  const reviewState = ready?.review === undefined ? 'unknown' : ready.review.enabled ? 'on' : 'off'
  return (
    <>
      <DreamsSwitch kind="dreams" scope={scope} session={session} view={view} setting={setting} />
      {scope.kind === 'global'
        ? null
        : <DreamsSwitch kind="review" scope={scope} session={session} view={view} setting={setting} note={dreamsOn === false ? t('dreams.review.notEffective') : undefined} />}
      {scope.kind === 'workspace' ? <SettingLink label={t('dreams.sessions.open')} buttonRef={opener} onClick={() => { setPicking(true) }} /> : null}
      {isPicking && scope.kind === 'workspace' && session.kind === 'ready'
        ? <ReviewSessions workspacePath={scope.workspacePath} session={session} reviewState={reviewState} onClose={() => { setPicking(false); opener.current?.focus() }} />
        : null}
    </>
  )
}

/** 一行开关：kind 是梦境本身或回看补记。note 是行内说明后面再跟的一句（梦境关着时补记不生效）。 */
function DreamsSwitch({ kind, scope, session, view, setting, note }: {
  kind: Switch
  scope: PageScope
  session: BorrowedSession
  view: CheckupView | undefined
  setting: DreamsSetting
  note?: string | undefined
}) {
  const t = useT()
  const gateway = useGateway()
  const menuId = useId()
  /** 上次保存没成功时按钮旁那一句（没存上，或连接断了、结果不明）。 */
  const [failed, setFailed] = useState<LocaleKey>()
  const isAll = scope.kind === 'all'
  const ready = setting.kind === 'ready' ? setting : undefined
  const current = kind === 'dreams'
    ? (ready === undefined ? undefined : { enabled: ready.enabled, isOwn: ready.isOwn })
    : ready?.review
  const isFollowing = current !== undefined && !isAll && !current.isOwn
  const defaultOn = ready === undefined ? undefined : kind === 'dreams' ? ready.overview.defaultEnabled : ready.overview.defaultSessionReview
  const shown = current === undefined ? t('dreams.value.unreadable') : valueText(t, current.enabled)
  const title = menuTitle(t, kind, scope)
  const value = isFollowing ? t('dreams.menu.follow', { value: shown }) : shown
  const aria = t(isFollowing ? 'dreams.menu.aria.follow' : 'dreams.menu.aria', { title, value: shown })
  const rows = !isAll || view === undefined || ready === undefined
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
    void gateway.execute(session.sessionId, command).then((r) => { setFailed(r.ok ? undefined : isOutcomeUnknown(r) ? 'command.outcomeUnknown' : 'dreams.menu.saveFailed') })
  }
  const isChecked = (choice: boolean | 'follow') => current !== undefined && (choice === 'follow' ? isFollowing : (isAll || current.isOwn) && current.enabled === choice)
  const description = kind === 'review' ? [t('dreams.settings.review.desc'), note].filter(Boolean).join(t('dreams.settings.descSep')) : undefined
  return (
    <SettingRow
      label={t(kind === 'dreams' ? 'dreams.menu.dreams' : 'dreams.menu.review')}
      description={description}
      menu={{
        value,
        aria,
        title,
        foot: kind === 'dreams' ? t(isAll ? 'dreams.menu.foot.all' : 'dreams.menu.foot') : t(isAll ? 'dreams.menu.reviewFoot.all' : 'dreams.menu.reviewFoot'),
        failedNote: failed === undefined ? undefined : t(failed),
        onClose: () => { setFailed(undefined) },
        children: ({ close }) => {
          const option = (choice: boolean | 'follow', name: string, hint: string) => (
            <MenuOption key={String(choice)} id={`${menuId}-${String(choice)}`} name={name} hint={hint} isChecked={isChecked(choice)} onChoose={() => { close(true); send(scope, choice) }} />
          )
          return (
            <>
              {isAll ? null : option('follow', t('dreams.menu.follow', { value: defaultOn === undefined ? t('dreams.value.unreadable') : valueText(t, defaultOn) }), t('dreams.menu.follow.hint'))}
              {option(true, t('dreams.value.on'), t(kind === 'dreams' ? 'dreams.menu.on.hint' : 'dreams.menu.reviewOn.hint'))}
              {option(false, t('dreams.value.off'), t(kind === 'dreams' ? 'dreams.menu.off.hint' : 'dreams.menu.reviewOff.hint'))}
              {rows.length > 0
                ? <OwnList title={t('checkup.auto.own.title')} rows={rows} onUnfollow={(target: Scope) => { close(true); send(target, 'follow') }} />
                : null}
            </>
          )
        },
      }}
    />
  )
}

/**
 * 没开梦境时的开启入口：发 set-dreams 开（这个范围单独设成开）。没存上、结果不明时按钮下写一句，值仍按视图。
 */
export function EnableDreams({ scope, session }: { scope: Exclude<PageScope, { kind: 'all' }>; session: BorrowedSession }) {
  const t = useT()
  const gateway = useGateway()
  const [failed, setFailed] = useState<LocaleKey>()
  const enable = () => {
    if (session.kind !== 'ready') return
    setFailed(undefined)
    void gateway.execute(session.sessionId, { cmd: 'set-dreams', scope, enabled: true }).then((r) => {
      setFailed(r.ok ? undefined : isOutcomeUnknown(r) ? 'command.outcomeUnknown' : 'dreams.menu.saveFailed')
    })
  }
  return (
    <div className="pm-dreams-run">
      <Button variant="primary" onClick={enable}>{t('dreams.off.enable')}</Button>
      {failed !== undefined ? <p className="pm-pending-error" role="status">{t(failed)}</p> : null}
    </div>
  )
}

/** run-dreams 失败时的本地说法：busy（项目、全局记忆各一句）、体检关了；其余照原话。 */
function runFailureKey(code: string | undefined, scope: Exclude<PageScope, { kind: 'all' }>): LocaleKey | undefined {
  if (code === 'busy') return scope.kind === 'global' ? 'dreams.run.busy.global' : 'dreams.run.busy.workspace'
  return code === 'governance-disabled' ? 'dreams.status.governanceOff' : undefined
}

export function RunNow({ scope, setting, isGovernanceEnabled, state, queued, onRan }: {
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
        const localeKey = runFailureKey(failure.code, scope)
        return localeKey === undefined ? false : { kind: 'failed', ...(failure.code !== undefined ? { code: failure.code } : {}), detail: localeKey, isLocalized: true }
      },
    })
  }
  return (
    <div ref={root} className="pm-dreams-run">
      <Button
        className={queued !== undefined || isRunning ? 'pm-run pm-run--busy' : 'pm-run'}
        unavailable={!isGovernanceEnabled ? t('dreams.run.offHint') : queued ?? (isRunning ? t('dreams.run.running') : runner.unavailable(key))}
        onClick={() => { run(false) }}
      >
        <RunIcon isBusy={queued !== undefined || isRunning} />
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

/** 没做完时用哪一句：凭据类告诉用户补好凭据再立即运行，提供方已不在的要重新配提供方或换模型；其余照旧等下次自动重试。 */
function failedKey(cause: DreamsCause): LocaleKey {
  if (dreamsFailureClass(cause) !== 'credential') return 'dreams.status.failed.cause'
  return cause.hostCode === 'NO_ADAPTER' ? 'dreams.status.failed.noAdapter' : 'dreams.status.failed.credential'
}

/** 概览卡状态格下面的一行小字：title 是悬停（没做完、模型用不了时的原话，已遮盖；没有原话时是原因码）。 */
interface StatusLine { text: string; title?: string | undefined }

/**
 * 概览卡状态格下面的小字：体检关了、排队中、运行状态不是「做完了」「还没跑过」时那一句（做完了、没跑过由标题和状态格说），
 * 换了模型、补记没读完、本周到上限。读不到设置时不写（标题已说）。
 */
export function statusLines(t: Translate, scope: PageScope, setting: DreamsSetting, isGovernanceEnabled: boolean, queued: string | undefined, now: number): StatusLine[] {
  if (setting.kind === 'unreadable') return []
  const lines: StatusLine[] = []
  const { run, overview } = setting
  const time = run?.at === undefined ? '' : formatDayTime(run.at, now, t)
  if (!isGovernanceEnabled) lines.push({ text: t('dreams.status.governanceOff') })
  if (scope.kind !== 'all' && setting.enabled) {
    // 排队说明占运行状态那一句的位置
    if (queued !== undefined) lines.push({ text: queued })
    else switch (run?.state ?? 'never') {
      case 'never':
      case 'completed':
        break
      case 'running': lines.push({ text: t('dreams.status.running') }); break
      case 'yielded': lines.push({ text: t('dreams.status.yielded', { time }) }); break
      case 'failed': {
        const n = formatNumber(run?.failureCount ?? 1)
        lines.push({
          text: run?.cause === undefined ? t('dreams.status.failed', { time, n }) : t(failedKey(run.cause), { time, n, cause: dreamsCauseText(run.cause, t) }),
          title: run?.cause?.message ?? run?.cause?.code,
        })
        break
      }
      case 'lost': lines.push({ text: t('dreams.status.lost', { time }) }); break
      case 'model-unavailable':
        lines.push({
          text: run?.cause === undefined ? t('dreams.status.modelUnavailable') : t('dreams.status.modelUnavailable.cause', { cause: dreamsCauseText(run.cause, t) }),
          title: run?.cause?.message ?? run?.cause?.code,
        })
        break
      default: lines.push({ text: t('dreams.status.unknown') })
    }
    if (run?.modelFallback !== undefined) lines.push({ text: t(run.modelFallback.to === 'checkup' ? 'dreams.status.fallback.checkup' : 'dreams.status.fallback.default') })
    if (setting.hasReviewTail) lines.push({ text: t('dreams.status.reviewTail') })
  }
  if (isCapped(overview)) lines.push({ text: t('dreams.status.week.capped', { cap: formatNumber(overview.weekCap) }) })
  return lines
}

/**
 * 单个范围的三项状态：上次运行（时刻，做完了带这次的用量；正在跑写正在运行）、下次运行（做完了且知道间隔天数时写最早哪天，
 * 其余写满足条件时；正在跑、到上限、体检关了写「—」）、本周用量。
 */
export function runStats(t: Translate, setting: Extract<DreamsSetting, { kind: 'ready' }>, isGovernanceEnabled: boolean, now: number): SummaryStat[] {
  const { run, overview } = setting
  const none = t('checkup.page.none')
  const state = run?.state ?? 'never'
  const last = state === 'never' ? t('dreams.page.title.never')
    : state === 'running' ? t('dreams.page.last.running')
      : run?.at === undefined ? none
        : state === 'completed' && run.usageTokens !== undefined ? t('dreams.page.last.usage', { time: formatDayTime(run.at, now, t), n: formatNumber(run.usageTokens) })
          : formatDayTime(run.at, now, t)
  const earliest = state === 'completed' && run?.at !== undefined && overview.minIntervalDays !== undefined ? run.at + overview.minIntervalDays * DAY : undefined
  const next = !isGovernanceEnabled || state === 'running' || isCapped(overview) ? none
    : earliest !== undefined && earliest > now ? t('dreams.page.next.at', { date: formatDay(earliest, now, t) })
      : t('dreams.page.next.whenReady')
  return [
    { label: t('dreams.page.stat.last'), value: last },
    { label: t('dreams.page.stat.next'), value: next },
    { label: t('dreams.page.stat.week'), value: weekStat(t, overview) },
  ]
}

/** 本周用量那一格：已用和上限；上限 0 写不设上限；到顶写已到上限。 */
export function weekStat(t: Translate, overview: DreamsOverview): string {
  return isCapped(overview) ? t('dreams.page.week.capped', { cap: formatNumber(overview.weekCap) })
    : overview.weekCap === 0 ? t('dreams.page.week.noCap', { a: formatNumber(overview.weekTokens) })
      : t('dreams.page.week', { a: formatNumber(overview.weekTokens), cap: formatNumber(overview.weekCap) })
}

export const dreamsControlsCss = `
.pm-dreams-run { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
.pm-dreams-run-confirm { max-width: 360px; }
`
