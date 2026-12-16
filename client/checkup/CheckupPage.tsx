/**
 * 记忆页的「记忆体检」页签，从上到下：
 * 1. 概览卡：一句结论（查了 N 条记忆、M 件需要你决策；从没体检过写「还没体检过」；覆盖没全或待处理读不全时不说「没有要你决定的事」），
 *    标题下没开梦境时写「上次体检后有 N 条新增或改动」（0 不写），再下面是结果行（进行中、完成、失败，见 ResultLines.tsx）；
 *    右上「立即体检」和「⋯」（全部重查）；三项状态：上次体检（开了梦境叫上次检查）、下次体检、上次用量；
 *    状态下面依次是梦境检查状态、覆盖没全、相关记忆的组合（已比、待比；待比不为 0 时下一行提示再体检接着比、可调高 token 上限，带去设置的入口）、
 *    待处理读不全的说明。项目没有记忆时只写一句，不出状态和说明。
 * 2. 需要你决策的事：只列体检来源（DecisionBlock）；点开任一档也算看过结果行。项目没有记忆时只在有体检交来的事时出。
 * 3. 健康分明细（项目没有记忆时不出）：分数和「共扣 N 分」，点开列扣分来源；有密钥写「暂不打分 · 密钥处理后恢复」。
 * 4. 体检设置：「自动体检」一行；开了记忆梦境的范围是不能改的「无」，下面一句说明，接上关掉梦境后按什么频率查。
 * 选「全部」时排三块（概览卡写合计和「立即体检会逐个检查…」，状态是最近一次检查、默认频率、单独设置的），不出健康分明细。
 * 体检在配置文件里关闭时只出一张写明关闭的概览卡。
 */
import { useId, useRef, useState, type ReactNode } from 'react'
import {
  checkupKey, isCoverageClear, sameScope,
  type CheckupView, type HealthView, type PendingView,
} from '../../src/gui/contract.ts'
import { isViewLoading, viewData, type BorrowedSession, type ViewState } from '../gateway.ts'
import { ViewMessage } from '../library/shared.tsx'
import { baseName, formatDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { allScopesSub, isInScope, scopeLabel, useCanOpen, useSectionJump, type NavStore, type PageScope } from '../nav.ts'
import { DecisionBlock, itemsFrom, useDecisionsShown } from '../pending/DecisionBlock.tsx'
import { DisclosureRow } from '../ui/DisclosureRow.tsx'
import { Module } from '../ui/Module.tsx'
import { latestStat, SummaryCard, type SummaryStat } from '../ui/SummaryCard.tsx'
import { AutoCheckup, effectiveFrequency } from './AutoCheckup.tsx'
import { coverageParts, partialOf } from './coverage.ts'
import { isDreamsScope, isScopeEmpty } from './dreams-duty.ts'
import { frequencyText, offDefaultSummary } from './frequency.ts'
import { dreamsStatus, joined, ResultRow } from './ResultLines.tsx'
import { FullRecheck, RunCheckup } from './RunCheckup.tsx'
import type { CheckupRuns } from './runs.ts'
import { isNeverChecked, scoreOf } from './score.ts'
import { markSeen, unseenResults, type Seen } from './seen.ts'
import { SettingRow } from './SettingRow.tsx'

type ScopeHealth = HealthView['layers'][number]
type ScopeEntry = CheckupView['scopes'][number]

const DEDUCTIONS = ['rule', 'content', 'freshness'] as const
const DEDUCTION_LABEL = {
  rule: 'checkup.status.deduction.rule',
  content: 'checkup.status.deduction.content',
  freshness: 'checkup.status.deduction.freshness',
} as const satisfies Record<(typeof DEDUCTIONS)[number], LocaleKey>
/** 扣分里的问题类型（governance/schema.ts FINDING_TYPES 里扣分的几类，加新鲜度的 stale）；认不出的照原样写。 */
const ISSUE_LABEL: Readonly<Record<string, LocaleKey>> = {
  expired: 'checkup.status.issue.expired',
  bloat: 'checkup.status.issue.bloat',
  orphan: 'checkup.status.issue.orphan',
  malformed: 'checkup.status.issue.malformed',
  conflict: 'checkup.status.issue.conflict',
  redundancy: 'checkup.status.issue.redundancy',
  misplaced: 'checkup.status.issue.misplaced',
  unclear: 'checkup.status.issue.unclear',
  stale: 'checkup.status.issue.stale',
}

/** 扣分保留一位小数（不足 0.1 的写 0.1，免得列出来却写 0）。 */
function formatPoints(points: number): string {
  return String(Math.max(0.1, Math.round(points * 10) / 10))
}

/** 待处理视图的状态：complete = 就绪且读全；incomplete = 就绪但待决账本没读全；unready = 还没就绪。后两种都不下「没有要你决定的事」的结论。 */
type PendingReadiness = 'complete' | 'incomplete' | 'unready'

export function CheckupPage({ scope, nav, session, runs, seen, healthState, checkupsState, pendingState, isGovernanceEnabled, projectCount, checkupProjectCount }: {
  scope: PageScope
  nav: NavStore
  session: BorrowedSession
  runs: CheckupRuns
  /** 进入这个范围时读的「看过」记录（记忆页给出）。 */
  seen: Seen
  /** 健康、体检、待处理视图（含加载状态），记忆页读好往下传。 */
  healthState: ViewState<HealthView>
  checkupsState: ViewState<CheckupView>
  pendingState: ViewState<PendingView>
  isGovernanceEnabled: boolean
  /** 左栏「N 个项目和全局」的项目数。 */
  projectCount: number
  /** 「全部」体检实际会查的项目数。 */
  checkupProjectCount: number
}) {
  const t = useT()
  const now = Date.now()
  const health = viewData(healthState)
  const checkups = viewData(checkupsState)
  const pending = viewData(pendingState)
  // 健康、体检视图没读到时分清还在读和读不到（出错、没生成、版本过期）：读不到不一直写「正在读取…」
  const unread = health === undefined && !isViewLoading(healthState)
    ? <ViewMessage state={healthState} idle={null} className="pm-summary-note" />
    : null
  const settingsHeading = useRef<HTMLHeadingElement>(null)
  useSectionJump(nav, 'settings', settingsHeading)
  const canOpenSettings = useCanOpen(nav, 'settings')
  // M：这个范围里来源是体检的三档合计
  const decisions = pending === undefined ? 0 : itemsFrom(pending.items, 'checkup', scope).length
  const isDecisionsShown = useDecisionsShown(decisions > 0, scope)
  if (!isGovernanceEnabled) {
    return <div className="pm-subpage"><SummaryCard title={t('settings.governanceOff')} /></div>
  }
  const readiness: PendingReadiness = pending === undefined ? 'unready' : pending.isIncomplete === true ? 'incomplete' : 'complete'
  const layers = health?.layers.filter(l => isInScope([l.layer], scope)) ?? []
  const scopeHealth = scope.kind === 'all' ? undefined : layers[0]
  const entry = scope.kind === 'all' ? undefined : checkups?.scopes.find(s => sameScope(s.scope, scope))
  // 这个项目没有记忆：概览卡只写一句，不出状态和健康分明细；有体检交来的事时「需要你决策的事」照常出
  // 同体检的口径（坏文件、列不出的目录也算有）：没有记忆时点「立即体检」只弹说明；体检视图还没读到时先不画「⋯」
  const isEmpty = isScopeEmpty(checkups, scope)
  const isNoMemories = isEmpty === true
  const hasDecisionBlock = !isNoMemories || isDecisionsShown
  const result = <ResultRow scope={scope} nav={nav} runs={runs} seen={seen} checkups={checkups} now={now} />
  const actions = (
    <>
      <RunCheckup scope={scope} runs={runs} checkups={checkups} projectCount={checkupProjectCount} isEmpty={isNoMemories} />
      {isEmpty !== false || runs.busyScope(scope) !== undefined ? null : <FullRecheck scope={scope} runs={runs} />}
    </>
  )
  const incomplete = readiness === 'incomplete' ? <p className="pm-summary-note">{t('checkup.status.incomplete')}</p> : null

  let summary: ReactNode
  if (scope.kind === 'all') {
    const n = layers.reduce((sum, l) => sum + l.totalMemories, 0)
    const checkable = checkups?.scopes.filter(s => s.isCheckable) ?? []
    const isNever = health !== undefined && layers.every(l => l.lastCheckupAt === null) && checkable.every(s => isNeverChecked(s.lastCheckupAt, s))
    const isClaimable = readiness === 'complete' && partialOf(layers).scopes === 0
    // 一个项目都没有时只写「全局记忆」，不写「只有全局记忆共 N 条」
    const scopes = projectCount === 0 ? scopeLabel({ kind: 'global' }, t) : allScopesSub(projectCount, t)
    const one = n === 1 ? '.one' : ''
    const title = health === undefined ? t(unread === null ? 'view.loading' : 'checkup.page.unread')
      : isNever ? t('checkup.page.title.never')
        : decisions > 0 ? t(`checkup.page.title.all${one}` as LocaleKey, { scopes, n: formatNumber(n), m: formatNumber(decisions) })
          : t(`checkup.page.title.all.${isClaimable ? 'clear' : 'bare'}${one}` as LocaleKey, { scopes, n: formatNumber(n) })
    summary = (
      <SummaryCard
        title={title}
        lines={(
          <>
            <p className="pm-summary-sub">{checkupProjectCount === 0 ? t('checkup.page.sub.all.none') : t(checkupProjectCount === 1 ? 'checkup.page.sub.all.one' : 'checkup.page.sub.all', { n: formatNumber(checkupProjectCount) })}</p>
            {unread}
            {result}
          </>
        )}
        actions={actions}
        stats={checkups === undefined || health === undefined ? [] : allStats(checkups, now, t)}
        foot={incomplete}
      />
    )
  } else if (isNoMemories) {
    summary = <SummaryCard title={t('checkup.run.empty.workspace')} lines={result} actions={actions} />
  } else {
    const n = scopeHealth?.totalMemories
    const lastAt = entry?.lastCheckupAt ?? scopeHealth?.lastCheckupAt ?? null
    const isNever = isNeverChecked(lastAt, entry)
    const isClaimable = readiness === 'complete' && isCoverageClear(scopeHealth?.coverage)
    const one = n === 1 ? '.one' : ''
    // 健康视图读到了、里面没有这个范围（记忆目录列不出的项目只在体检视图里）：读不到，不一直写「正在读取」；
    // 体检视图还在读时可能是没有记忆的项目，先等它
    const isMissingHealth = health !== undefined && scopeHealth === undefined && !(isEmpty === undefined && isViewLoading(checkupsState))
    const title = (health === undefined && unread !== null) || isMissingHealth ? t('checkup.page.unread')
      : n === undefined ? t('view.loading')
        : isNever ? t('checkup.page.title.never')
          : decisions > 0 ? t(n === 1 ? 'checkup.page.title.one' : 'checkup.page.title', { n: formatNumber(n), m: formatNumber(decisions) })
            : t(`checkup.page.title.${isClaimable ? 'clear' : 'bare'}${one}` as LocaleKey, { n: formatNumber(n) })
    const dreams = entry === undefined ? undefined : dreamsStatus(entry, now, t)
    const coverage = scopeHealth?.coverage
    // 没开梦境：上次体检后的新增和改动（随记忆改动更新），覆盖行里停在体检那一刻的「改过还没重查」就不再写；梦境每次运行自己会写记忆，不写这个数
    const isDreams = isDreamsScope(entry?.checkupDuty)
    const changed = isDreams || isNever ? undefined : scopeHealth?.changedSinceCheckup
    // 相关记忆的组合只有一轮装不下一批时才有；「全部」不写（各范围的组合不相加，项目轮里含全局记忆）
    const pairs = coverage?.pairs
    summary = (
      <SummaryCard
        title={title}
        lines={(
          <>
            {changed === undefined || changed === 0 ? null : <p className="pm-summary-sub pm-summary-changed">{t('checkup.page.changed', { n: formatNumber(changed) })}</p>}
            {unread}
            {result}
          </>
        )}
        actions={actions}
        stats={health === undefined ? [] : scopeStats(entry, lastAt, now, t)}
        foot={dreams === undefined && isCoverageClear(coverage) && pairs === undefined && incomplete === null ? null : (
          <>
            {dreams === undefined ? null : <p className="pm-summary-note">{dreams}</p>}
            {isCoverageClear(coverage) ? null : <p className="pm-summary-note">{joined(coverageParts(coverage!, now, t, { withoutChanged: !isDreams }))}</p>}
            {pairs === undefined ? null : (
              <p className="pm-summary-note">{t('checkup.status.pairs', { done: formatNumber(pairs.total - pairs.pending), pending: formatNumber(pairs.pending) })}</p>
            )}
            {pairs === undefined || pairs.pending === 0 ? null : (
              <p className="pm-summary-note">
                {t('checkup.status.pairs.more')}
                {canOpenSettings
                  ? <>{' '}<button type="button" className="pm-link" onClick={() => { nav.openSettings('checkupTokenCap') }}>{t('checkup.status.pairs.settings')}</button></>
                  : null}
              </p>
            )}
            {incomplete}
          </>
        )}
      />
    )
  }

  return (
    <div className="pm-subpage">
      {summary}
      {!hasDecisionBlock ? null : <DecisionBlock
        nav={nav}
        session={session}
        scope={scope}
        source="checkup"
        pendingState={pendingState}
        checkups={checkups}
        seen={seen}
        now={now}
        // 在体检页点开任一档也算看过结果行（同在待处理页看过）；正在体检这个范围时那一行写的是进行中，不记
        onTierOpen={() => {
          if (checkups === undefined || runs.busyScope(scope) !== undefined) return
          markSeen(checkups, unseenResults(scope, seen, checkups))
        }}
      />}
      {scope.kind === 'all' || scopeHealth === undefined || isNoMemories ? null : <HealthDetail scopeHealth={scopeHealth} entry={entry} />}
      <Module
        title={t('checkup.settings.title')}
        headingRef={settingsHeading}
        foot={checkups === undefined ? undefined
          : scope.kind === 'all' ? t('checkup.settings.foot.all')
            : isDreamsScope(entry?.checkupDuty) ? dreamsNote(scope, checkups, t)
              : t('checkup.settings.foot')}
      >
        {checkups === undefined
          ? <ViewMessage state={checkupsState} idle={t('view.loading')} className="pm-module-message" />
          : scope.kind !== 'all' && isDreamsScope(entry?.checkupDuty)
            ? (
              <SettingRow
                label={t('checkup.auto')}
                locked={{
                  value: t('checkup.settings.none'),
                  aria: t('checkup.auto.aria', { title: scope.kind === 'global' ? t('checkup.auto.title.global') : t('checkup.auto.title.workspace', { name: baseName(scope.workspacePath) }), value: t('checkup.settings.none') }),
                  reason: t(scope.kind === 'global' ? 'checkup.settings.dreams.global' : 'checkup.settings.dreams.workspace'),
                }}
              />
            )
            // 换范围时收起菜单、清掉没生效的草稿
            : <AutoCheckup key={checkupKey(scope)} scope={scope} nav={nav} session={session} view={checkups} />}
      </Module>
    </div>
  )
}

/**
 * 开了记忆梦境的范围，体检设置下面那一句：为什么自动体检是「无」，同一行接上关掉梦境后按什么频率查——
 * 单独设过的写原来设的值留着，跟随默认的写按默认频率查。
 */
function dreamsNote(scope: Exclude<PageScope, { kind: 'all' }>, view: CheckupView, t: Translate): string {
  // 按视图里同一个范围的键查频率：导航来的路径可能多一个末尾分隔符
  const { frequency, isOwn } = effectiveFrequency(view, view.scopes.find(s => sameScope(s.scope, scope))?.scope ?? scope)
  return t('checkup.settings.dreams.withNote', {
    reason: t(scope.kind === 'global' ? 'checkup.settings.dreams.global' : 'checkup.settings.dreams.workspace'),
    note: isOwn ? t('checkup.auto.dreamsNote.own', { value: frequencyText(frequency, t) }) : t('checkup.auto.dreamsNote.follow'),
  })
}

/**
 * 单个范围的三项状态：上次体检（手动、自动）、下次体检、上次用量。开了记忆梦境的项目第一格叫「上次检查」：
 * 梦境里的体检一步不写体检完成记录，取上次体检和梦境体检一步上次查成的时刻里较新的一个，取自梦境的标「记忆梦境」。
 */
function scopeStats(entry: ScopeEntry | undefined, lastAt: number | null, now: number, t: Translate): SummaryStat[] {
  const none = t('checkup.page.none')
  const isDreams = isDreamsScope(entry?.checkupDuty)
  const dreamsAt = isDreams ? entry?.dreamsCheckedAt : undefined
  const last = dreamsAt !== undefined && (lastAt === null || dreamsAt > lastAt) ? t('checkup.page.last.dreams', { date: formatDay(dreamsAt, now, t) })
    : lastAt === null ? t('checkup.page.never')
      : entry?.lastCheckupBy === 'manual' ? t('checkup.page.last.manual', { date: formatDay(lastAt, now, t) })
        : entry?.lastCheckupBy === 'auto' ? t('checkup.page.last.auto', { date: formatDay(lastAt, now, t) })
          : formatDay(lastAt, now, t)
  // 开了梦境的写由梦境代替；职责看不出的、没做完、模型用不了时不写下次（结果行说什么时候再试）
  const next = isDreams ? t('checkup.page.next.dreams')
    : entry === undefined || entry.checkupDuty !== 'full' ? none
      : entry.frequency === 'manual' ? frequencyText('manual', t)
        : entry.failure !== null || entry.modelUnavailable !== null ? none
          : entry.isDue ? t('checkup.status.due')
            : entry.nextCheckupAt !== null ? t('checkup.page.next.at', { time: formatDayTime(entry.nextCheckupAt, now, t) }) : none
  const usage = entry?.lastResult?.usageTokens
  return [
    { label: t(isDreams ? 'checkup.page.stat.lastCheck' : 'checkup.page.stat.last'), value: last },
    { label: t('checkup.page.stat.next'), value: next },
    { label: t('checkup.page.stat.usage'), value: usage === undefined ? none : t('checkup.page.usage', { n: formatNumber(usage) }) },
  ]
}

/** 「全部」的三项状态：最近一次检查（哪天、哪个范围；记忆删光的项目不算）、默认频率、单独设置和开了梦境的范围。 */
function allStats(view: CheckupView, now: number, t: Translate): SummaryStat[] {
  return [
    latestStat(
      t('checkup.page.stat.latest'), view.scopes.filter(s => s.isCheckable), s => s.lastCheckupAt ?? undefined,
      (s, at) => t('checkup.page.latest', { date: formatDay(at, now, t), name: scopeLabel(s.scope, t) }), t('checkup.page.never'),
    ),
    { label: t('checkup.page.stat.default'), value: frequencyText(view.defaultFrequency, t) },
    { label: t('checkup.page.stat.own'), value: joined(offDefaultSummary(view, t)) },
  ]
}

/**
 * 健康分明细：一行写分数和「共扣 N 分」（都是 0 写「没有扣分」），点开列出规则检查、内容检查、新鲜度各扣几分、包括哪些问题（扣 0 分的不列）；
 * 开了梦境的范围再加一句矛盾由梦境处理。有密钥写「暂不打分 · 密钥处理后恢复」，从没体检过写还没打分，都是 0 又没有梦境那句时没有可列的，这三种不展开。
 */
function HealthDetail({ scopeHealth, entry }: { scopeHealth: ScopeHealth; entry: ScopeEntry | undefined }) {
  const t = useT()
  const listId = useId()
  const [isOpen, setOpen] = useState(false)
  const isDreams = isDreamsScope(entry?.checkupDuty)
  const score = scoreOf(scopeHealth, entry)
  const deductions = DEDUCTIONS.filter(d => scopeHealth.deductions[d].points > 0)
  const total = deductions.reduce((sum, d) => sum + scopeHealth.deductions[d].points, 0)
  // 「没有扣分」只写在分数行；展开里只列扣分项和梦境那句
  const hasList = deductions.length > 0 || isDreams
  return (
    <Module title={t('checkup.health.title')}>
      {typeof score !== 'number'
        ? (
          <DisclosureRow className="pm-health-row">
            <span className="pm-health-score">{score === 'secret' ? t('status.unscored') : t('health.unscored')}</span>
            {score === 'secret' ? <span className="pm-health-total">{t('checkup.health.secret')}</span> : null}
          </DisclosureRow>
        )
        : (
          <>
            <DisclosureRow className="pm-health-row" isOpen={isOpen} controls={listId} onToggle={hasList ? () => { setOpen(!isOpen) } : undefined}>
              <span className="pm-health-score">{t('health.score', { score: formatNumber(score) })}</span>
              <span className="pm-health-total">{deductions.length === 0 ? t('checkup.status.noDeduction') : t('checkup.health.total', { n: formatPoints(total) })}</span>
            </DisclosureRow>
            {isOpen && hasList
              ? (
                <ul id={listId} className="pm-health-deductions">
                  {deductions.map((d) => {
                    const { points, types } = scopeHealth.deductions[d]
                    const label = t(DEDUCTION_LABEL[d])
                    const typeText = types.map(type => (ISSUE_LABEL[type] === undefined ? type : t(ISSUE_LABEL[type]))).join(t('checkup.status.listSep'))
                    return (
                      <li key={d}>
                        {types.length === 0
                          ? t('checkup.status.deduction.bare', { label, points: formatPoints(points) })
                          : t('checkup.status.deduction', { label, points: formatPoints(points), types: typeText })}
                      </li>
                    )
                  })}
                  {isDreams ? <li>{t('checkup.status.dreams.scoreNote')}</li> : null}
                </ul>
              )
              : null}
          </>
        )}
    </Module>
  )
}

export const checkupPageCss = `
.pm-module-message { margin: 0; padding: 12px 16px; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); }
.pm-health-score { font-size: 14px; line-height: 1.5; }
.pm-health-total { flex: 1 1 0; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); text-align: right; }
.pm-health-deductions {
  list-style: none; display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0 16px 12px;
  font-size: 12px; line-height: 1.5; color: var(--pm-text-2);
}
`
