/**
 * 记忆页的「记忆梦境」页，和体检页同一套顺序：概览卡 → 需要你决策的事（只列梦境来源）→ 运行记录 → 梦境设置。
 * - 概览卡：标题写最近一次运行整理了几条记忆、几件要你决定（还没运行过写「还没运行过」；报告没读到时只说要不要你决定；
 *   待处理没读全时不写「没有要你决定的事」），小字说能撤销；右上「立即运行」；三项状态；状态格下面是运行状态那几句。
 * - 运行记录里点「有 N 份稿等你看」：留在本页，展开「需要你决策的事」的「建议关注」并滚过去。
 * - 项目没有记忆（同体检的口径）：概览卡只写一句，不出状态和运行记录，有梦境交来的事时照常出「需要你决策的事」，设置照常。
 * - 单个范围没开梦境：只出一张说明卡和「开启」，下面一句开启后自动体检怎么变；不出其余三块。「全部」照样四块。
 * - 导航带 section 'runs'（待处理页底部那一行的链接）：滚到运行记录，焦点落在它的标题上。
 * 开关、运行状态、用量取体检视图；报告由记忆页现取（打开时、视图重写时、自己的命令做成后）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { checkupKey, type CheckupView, type DreamsRunReport } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, useNavTarget, type NavStore, type PageScope } from '../nav.ts'
import { DecisionBlock, itemsFrom } from '../pending/DecisionBlock.tsx'
import { isScopeEmpty } from '../checkup/dreams-duty.ts'
import type { Seen } from '../checkup/seen.ts'
import { Module } from '../ui/Module.tsx'
import { latestStat, SummaryCard, type SummaryStat } from '../ui/SummaryCard.tsx'
import { DreamsSettings, EnableDreams, queuedText, RunNow, runStats, statusLines, weekStat, type RunNowState } from './DreamsControls.tsx'
import { changedMemoryCount, RunReport } from './RunReport.tsx'
import { dreamsSetting, isDreamsOnIn, type DreamsReportHandle, type DreamsSetting } from './report.ts'

export function DreamsTab({ scope, session, nav, checkups, isGovernanceEnabled, report, runNow, seen, now = Date.now() }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  checkups: CheckupView | undefined
  isGovernanceEnabled: boolean
  report: DreamsReportHandle
  /** 立即运行的状态，记忆页这一层建（见 DreamsControls 的 useRunNowState）。 */
  runNow: RunNowState
  /** 进入这个范围时读的「显示过」记录（卡上的「新」）。 */
  seen: Seen
  now?: number
}) {
  const t = useT()
  const setting = dreamsSetting(checkups, scope)
  const pending = useGateway().useView(session, 'pending')
  // 立即运行做完的那次：运行记录展开并滚到它
  const [focus, setFocus] = useState<{ entryId: string; nonce: number }>()
  const [expandAdvice, setExpandAdvice] = useState(0)
  const runsHeading = useRef<HTMLHeadingElement>(null)
  useSectionJump(nav, runsHeading)
  const decisions = pending.status === 'ready' ? itemsFrom(pending.data.items, 'dreams', scope).length : undefined
  /** 没有记忆的项目里「需要你决策的事」出过的范围：最后一件处理完后留着这一块，结果行和撤销不跟着消失。 */
  const [decisionsShownIn, setDecisionsShownIn] = useState<string>()
  const key = checkupKey(scope)
  const hasDecisions = (decisions ?? 0) > 0
  useEffect(() => { if (hasDecisions) setDecisionsShownIn(key) }, [hasDecisions, key])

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

  const isClaimable = pending.status === 'ready' && pending.data.isIncomplete !== true
  const queued = queuedText(t, checkups, scope, setting, runNow)
  const lines = statusLines(t, scope, setting, isGovernanceEnabled, queued, now)
  // 这个项目没有记忆：概览卡只写一句，不出状态和运行记录；有梦境交来的事时「需要你决策的事」照常出。读不到设置时先说读不到
  const isNoMemories = setting.kind === 'ready' && isScopeEmpty(checkups, scope) === true
  const hasDecisionBlock = !isNoMemories || hasDecisions || decisionsShownIn === key
  return (
    <div className="pm-subpage">
      <SummaryCard
        title={isNoMemories ? t('dreams.page.empty.workspace') : titleOf(t, scope, setting, report.load.kind === 'ready' ? report.load.report.runs : undefined, decisions, isClaimable)}
        lines={setting.kind === 'unreadable' || isNoMemories
          ? null
          : <p className="pm-summary-sub">{scope.kind === 'all' ? t(setting.enabled ? 'dreams.status.on.all' : 'dreams.status.off.all') : t('dreams.page.undoable')}</p>}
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
        stats={setting.kind === 'unreadable' || isNoMemories ? [] : scope.kind === 'all' ? allStats(t, setting, checkups, now) : runStats(t, setting, isGovernanceEnabled, now)}
        foot={lines.length === 0 ? null : (
          <>{lines.map((line, i) => <p key={i} className="pm-summary-note" title={line.title}>{line.text}</p>)}</>
        )}
      />
      {hasDecisionBlock ? <DecisionBlock nav={nav} session={session} scope={scope} source="dreams" checkups={checkups} seen={seen} now={now} expandAdvice={expandAdvice} /> : null}
      {isNoMemories ? null : <RunReport
        scope={scope}
        session={session}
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

/**
 * 概览卡标题：读不到设置写读不到；还没运行过写「还没运行过」；「全部」和报告没读到时只说要不要你决定；
 * 读到报告时写最近一次收了尾的运行整理了几条（整批撤销过的、一条没动的不写这一段）。待处理没读全或没就绪时不写「没有要你决定的事」。
 */
function titleOf(t: Translate, scope: PageScope, setting: DreamsSetting, runs: readonly DreamsRunReport[] | undefined, decisions: number | undefined, isClaimable: boolean): string {
  if (setting.kind === 'unreadable') return t('dreams.status.unreadable')
  if (scope.kind !== 'all' && (setting.run?.state ?? 'never') === 'never') return t('dreams.page.title.never')
  const latest = scope.kind === 'all' ? undefined
    : runs?.filter(r => r.state !== 'running').reduce<DreamsRunReport | undefined>((best, r) => (best === undefined || r.at > best.at ? r : best), undefined)
  const n = latest === undefined || latest.state === 'undone' ? 0 : changedMemoryCount(latest)
  const m = decisions ?? 0
  if (n > 0) {
    const one = n === 1
    const key: LocaleKey = m > 0 ? (one ? 'dreams.page.title.one' : 'dreams.page.title')
      : isClaimable ? (one ? 'dreams.page.title.clear.one' : 'dreams.page.title.clear')
        : one ? 'dreams.page.title.bare.one' : 'dreams.page.title.bare'
    return t(key, { n: formatNumber(n), m: formatNumber(m) })
  }
  if (m > 0) return t('dreams.page.title.decisions', { m: formatNumber(m) })
  if (isClaimable) return t('checkup.status.all.clear')
  return t(scope.kind === 'all' ? 'dreams.page.title.all' : 'dreams.page.title.on')
}

/** 「全部」的三项状态：最近一次运行（哪天、哪个范围）、默认开关、本周用量。 */
function allStats(t: Translate, setting: Extract<DreamsSetting, { kind: 'ready' }>, view: CheckupView | undefined, now: number): SummaryStat[] {
  return [
    latestStat(
      t('dreams.page.stat.latest'), view?.scopes ?? [], s => (s.dreams?.run.state === 'never' ? undefined : s.dreams?.run.at),
      (s, at) => t('dreams.page.latest', { time: formatDayTime(at, now, t), name: scopeLabel(s.scope, t) }), t('dreams.page.title.never'),
    ),
    { label: t('dreams.page.stat.default'), value: t(setting.enabled ? 'dreams.value.on' : 'dreams.value.off') },
    { label: t('dreams.page.stat.week'), value: weekStat(t, setting.overview) },
  ]
}

/** 梦境设置下面那一句：什么时候自动运行（知道间隔天数时带上）。读不到设置时不写。 */
function settingsFoot(t: Translate, setting: DreamsSetting): string | undefined {
  if (setting.kind === 'unreadable') return undefined
  const days = setting.overview.minIntervalDays
  return days === undefined ? t('dreams.settings.foot.noDays') : t('dreams.settings.foot', { days: formatNumber(days) })
}

/** 导航带 section 'runs' 时（每次导航一次）：滚到运行记录，焦点落在它的标题上。 */
function useSectionJump(nav: NavStore, heading: RefObject<HTMLHeadingElement | null>) {
  const target = useNavTarget(nav)
  const handled = useRef<typeof target | undefined>(undefined)
  useLayoutEffect(() => {
    if (target.section !== 'runs' || handled.current === target || heading.current === null) return
    handled.current = target
    heading.current.scrollIntoView?.({ block: 'start' })
    heading.current.focus({ preventScroll: true })
  })
}
