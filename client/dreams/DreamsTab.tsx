/**
 * 记忆页的「记忆梦境」页，和体检页同一套顺序：概览卡 → 需要你决策的事（只列梦境来源）→ 运行记录 → 梦境设置。
 * - 概览卡：标题说最近一次运行做完没有（总览写哪一处、什么时候），小字写整理了几条、这次和本周的用量，下面是运行状态那几句，
 *   做完过、运行前快照开着时最后一行说能在运行记录里还原；右上「立即运行」。几件要决策由「需要你决策的事」说，这里不写。
 * - 运行记录里点「有 N 份稿等你看」：留在本页，展开「需要你决策的事」的「建议关注」并滚过去。
 * - 项目没有记忆（同体检的口径）：概览卡只写一句，不出运行记录，有梦境交来的事时照常出「需要你决策的事」，设置照常。
 * - 单个范围没开梦境：只出一张说明卡和「开启」，下面一句开启后自动体检怎么变；不出其余三块。「全部」照样四块。
 * - 导航带 section 'runs'（待处理页底部那一行的链接）：滚到运行记录，焦点落在它的标题上。
 * 开关、运行状态、用量取体检视图；报告由记忆页现取（打开时、视图重写时、自己的命令做成后）。
 */
import { useEffect, useRef, useState } from 'react'
import { checkupKey, type CheckupView, type DreamsRunReport, type PendingView } from '../../src/gui/contract.ts'
import { isViewLoading, viewData, type BorrowedSession, type ViewState } from '../gateway.ts'
import { formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import { scopeLabel, useNavTarget, useSectionJump, type NavStore, type PageScope } from '../nav.ts'
import { DecisionBlock, itemsFrom, useDecisionsShown } from '../pending/DecisionBlock.tsx'
import { isScopeEmpty } from '../checkup/dreams-duty.ts'
import { joined } from '../checkup/ResultLines.tsx'
import type { Seen } from '../checkup/seen.ts'
import { Module } from '../ui/Module.tsx'
import { SummaryCard } from '../ui/SummaryCard.tsx'
import { DreamsSettings, EnableDreams, queuedText, RunNow, statusLines, weekText, type RunNowState } from './DreamsControls.tsx'
import { changedMemoryCount, RunReport, type RunFocus } from './RunReport.tsx'
import { dreamsSetting, isDreamsOnIn, runItems, type DreamsReportHandle, type DreamsSetting, type RunItem } from './report.ts'

export function DreamsTab({ scope, session, nav, checkupsState, pendingState: pending, isGovernanceEnabled, report, runNow, seen, now = Date.now() }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  /** 体检、待处理视图（含加载状态），记忆页读好往下传。 */
  checkupsState: ViewState<CheckupView>
  pendingState: ViewState<PendingView>
  isGovernanceEnabled: boolean
  report: DreamsReportHandle
  /** 立即运行的状态，记忆页这一层建（见 DreamsControls 的 useRunNowState）。 */
  runNow: RunNowState
  /** 进入这个范围时读的「显示过」记录（卡上的「新」）。 */
  seen: Seen
  now?: number
}) {
  const t = useT()
  const checkups = viewData(checkupsState)
  const setting = dreamsSetting(checkups, scope)
  // 体检视图还在读：先写「正在读取…」，不当成读不到设置
  const isLoading = checkups === undefined && isViewLoading(checkupsState)
  // 立即运行做完的那次、或从待处理跳过来要看的那次：运行记录展开并滚到它
  const [focus, setFocus] = useState<RunFocus>()
  const [expandAdvice, setExpandAdvice] = useState(0)
  const runsHeading = useRef<HTMLHeadingElement>(null)
  useSectionJump(nav, 'runs', runsHeading)
  const target = useNavTarget(nav)
  useEffect(() => {
    const { runId } = target
    // 落定就清掉：运行记录之后重新挂载（关掉梦境再开、报告重取）时不再滚过去、抢焦点
    if (runId !== undefined) setFocus(prev => ({ entryId: runId, nonce: (prev?.nonce ?? 0) + 1, onLanded: () => { setFocus(undefined) } }))
  }, [target])
  const decisions = pending.status === 'ready' ? itemsFrom(pending.data.items, 'dreams', scope).length : undefined
  const isDecisionsShown = useDecisionsShown((decisions ?? 0) > 0, scope)

  if (isLoading) return <div className="pm-subpage"><SummaryCard title={t('view.loading')} /></div>
  if (scope.kind !== 'all' && setting.kind === 'ready' && !setting.enabled) {
    const kind = scope.kind === 'global' ? 'global' : 'workspace'
    return (
      <div className="pm-subpage">
        <SummaryCard
          title={t('dreams.off.title')}
          lines={<p className="pm-summary-sub">{t(`dreams.off.desc.${kind}`)}</p>}
          actions={<EnableDreams scope={scope} session={session} />}
        />
        <p className="pm-module-foot">{t(`dreams.off.foot.${kind}`)}</p>
      </div>
    )
  }

  const queued = queuedText(t, checkups, scope, setting, runNow)
  const lines = statusLines(t, scope, setting, isGovernanceEnabled, queued, now)
  // 这个项目没有记忆：概览卡只写一句，不出运行记录；有梦境交来的事时「需要你决策的事」照常出。读不到设置时先说读不到
  const isNoMemories = setting.kind === 'ready' && isScopeEmpty(checkups, scope) === true
  const hasDecisionBlock = !isNoMemories || isDecisionsShown
  const isShown = setting.kind === 'ready' && !isNoMemories
  const runs = report.load.kind === 'ready' ? report.load.report.runs : undefined
  // 还原入口在运行记录里：至少有过一次收了尾的运行才说。运行前快照关着时没有还原入口；旧进程写的视图没有这一项，按开着
  const canRestore = isShown && scope.kind !== 'all' && setting.overview.restoreSnapshots !== false
    && (setting.run?.state === 'completed' || runs?.some(r => r.state !== 'running') === true)
  return (
    <div className="pm-subpage">
      <SummaryCard
        title={isNoMemories ? t('dreams.page.empty.workspace') : scope.kind === 'all' ? allTitle(t, setting, checkups, now) : titleOf(t, setting, isGovernanceEnabled, queued)}
        lines={(
          <>
            {isShown ? <p className="pm-summary-sub">{joined([...lastRunParts(t, setting, runs), weekText(t, setting.overview)])}</p> : null}
            {isShown && scope.kind === 'all' ? <p className="pm-summary-sub">{t(setting.enabled ? 'dreams.status.on.all' : 'dreams.status.off.all')}</p> : null}
            {lines.map((line, i) => <p key={i} className="pm-summary-sub" title={line.title}>{line.text}</p>)}
            {canRestore ? <p className="pm-summary-sub">{t('dreams.page.undoable')}</p> : null}
          </>
        )}
        actions={scope.kind === 'all' ? null : (
          <RunNow
            key={checkupKey(scope)}
            scope={scope}
            setting={setting}
            isGovernanceEnabled={isGovernanceEnabled}
            state={runNow}
            queued={queued}
            onRan={(entryId) => {
              if (entryId !== undefined) setFocus(prev => ({ entryId, nonce: (prev?.nonce ?? 0) + 1 }))
              report.reload()
            }}
          />
        )}
      />
      {hasDecisionBlock ? <DecisionBlock nav={nav} session={session} scope={scope} source="dreams" pendingState={pending} checkups={checkups} seen={seen} now={now} expandAdvice={expandAdvice} /> : null}
      {isNoMemories ? null : <RunReport
        scope={scope}
        session={session}
        nav={nav}
        load={report.load}
        isOff={setting.kind === 'ready' && !isDreamsOnIn(checkups, scope)}
        focus={focus}
        now={now}
        headingRef={runsHeading}
        onChanged={report.reload}
        onShowDrafts={() => { setExpandAdvice(n => n + 1) }}
      />}
      <Module title={t('dreams.settings.title')} foot={settingsFoot(t, setting)}>
        <DreamsSettings scope={scope} session={session} view={checkups} setting={setting} />
      </Module>
    </div>
  )
}

type ReadySetting = Extract<DreamsSetting, { kind: 'ready' }>

/** 单个范围的标题：说最近一次运行做完没有。体检在配置里关了、正在排队时先说这两样。 */
function titleOf(t: Translate, setting: DreamsSetting, isGovernanceEnabled: boolean, queued: string | undefined): string {
  if (setting.kind === 'unreadable') return t('dreams.status.unreadable')
  if (!isGovernanceEnabled) return t('dreams.page.title.off')
  if (queued !== undefined) return t('dreams.page.title.queued')
  switch (setting.run?.state ?? 'never') {
    case 'never': return t('dreams.page.title.never')
    case 'running': return t('dreams.page.title.running')
    case 'completed': return t('dreams.page.title.completed')
    case 'yielded':
    case 'lost': return t('dreams.page.title.stopped')
    case 'failed': return t('dreams.page.title.failed')
    case 'model-unavailable': return t('dreams.page.title.paused')
    default: return t('dreams.page.title.unknown')
  }
}

/** 总览的标题：最近一次运行在哪、什么时候；一次都没有写「还没运行过」。 */
function allTitle(t: Translate, setting: DreamsSetting, view: CheckupView | undefined, now: number): string {
  if (setting.kind === 'unreadable') return t('dreams.status.unreadable')
  const [latest] = (view?.scopes ?? [])
    .flatMap(({ scope, dreams }) => (dreams?.run.at === undefined || dreams.run.state === 'never' ? [] : [{ scope, at: dreams.run.at }]))
    .sort((a, b) => b.at - a.at)
  return latest === undefined ? t('dreams.page.title.never') : t('dreams.page.latest', { time: formatDayTime(latest.at, now, t), name: scopeLabel(latest.scope, t) })
}

/**
 * 最近一次运行整理了几条、用了多少。条数取报告里最近一次收了尾的运行，已还原、整批撤销过的和一条没动的不写；
 * 没改动的运行不进报告，报告里最近的那次可能是更早的，对得上这次的条目才写。用量只在做完时写。
 */
function lastRunParts(t: Translate, { run }: ReadySetting, runs: readonly DreamsRunReport[] | undefined): string[] {
  const latest = runItems(runs ?? []).filter(item => item.run.state !== 'running').reduce<RunItem | undefined>((best, item) => (best === undefined || item.run.at > best.run.at ? item : best), undefined)
  const isSameRun = latest !== undefined && run?.entryId !== undefined && latest.entryIds.includes(run.entryId)
  const n = !isSameRun || latest.run.state === 'undone' || latest.run.state === 'restored' ? 0 : changedMemoryCount(latest.run)
  return [
    ...(n > 0 ? [t(n === 1 ? 'dreams.page.changed.one' : 'dreams.page.changed', { n: formatNumber(n) })] : []),
    ...(run?.state === 'completed' && run.usageTokens !== undefined ? [t('dreams.page.usage', { n: formatNumber(run.usageTokens) })] : []),
  ]
}

/** 梦境设置下面那一句：什么时候自动运行（知道间隔天数时带上）。读不到设置时不写。 */
function settingsFoot(t: Translate, setting: DreamsSetting): string | undefined {
  if (setting.kind === 'unreadable') return undefined
  const days = setting.overview.minIntervalDays
  return days === undefined ? t('dreams.settings.foot.noDays') : t('dreams.settings.foot', { days: formatNumber(days) })
}
