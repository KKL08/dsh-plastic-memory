/**
 * 记忆页的「记忆体检」页签，从上到下：
 * 1. 概览卡：最近一次体检做完没有、查了多少、新增几件、用了多少 token（写什么见 summary.tsx）；右上「立即体检」和「⋯」（全部重查）。
 *    几件要决策由下面那一块说，自动体检的频率在顶部「治理策略」里，这里都不重复。项目没有记忆时只写一句。
 * 2. 需要你决策的事：只列体检来源（DecisionBlock）；点开任一档也算看过这次结果。项目没有记忆时只在有体检交来的事时出。
 * 3. 健康分明细（项目没有记忆时、总览里不出）：分数和「共扣 N 分」，点开列扣分来源；有密钥写「暂不打分 · 密钥处理后恢复」。
 * 体检在配置文件里关闭时只出一张写明关闭的概览卡。
 */
import { useId, useState } from 'react'
import { sameScope, type CheckupView, type HealthView, type PendingView } from '../../src/gui/contract.ts'
import { isViewLoading, viewData, type BorrowedSession, type ViewState } from '../gateway.ts'
import { formatNumber, useT } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { useCanOpen, type NavStore, type PageScope } from '../nav.ts'
import { ViewMessage } from '../library/shared.tsx'
import { DecisionBlock, itemsFrom, useDecisionsShown } from '../pending/DecisionBlock.tsx'
import { DisclosureRow } from '../ui/DisclosureRow.tsx'
import { Module } from '../ui/Module.tsx'
import { SummaryCard } from '../ui/SummaryCard.tsx'
import { isDreamsScope, isScopeEmpty } from './dreams-duty.ts'
import type { ScopeEntry, ScopeHealth } from './latest.ts'
import { SummaryLines } from './ResultLines.tsx'
import { FullRecheck, RunCheckup } from './RunCheckup.tsx'
import type { CheckupRuns } from './runs.ts'
import { scoreOf, unscoredKey } from './score.ts'
import { markSeen, unseenResults, type Seen } from './seen.ts'
import { allSummary, eachLine, emptySummary, scopeSummary, type Summary } from './summary.tsx'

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

export function CheckupPage({ scope, nav, session, runs, seen, healthState, checkupsState, pendingState, isGovernanceEnabled, checkupProjectCount }: {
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
  /** 「全部」体检实际会查的项目数。 */
  checkupProjectCount: number
}) {
  const t = useT()
  const now = Date.now()
  const health = viewData(healthState)
  const checkups = viewData(checkupsState)
  const pending = viewData(pendingState)
  const canOpenSettings = useCanOpen(nav, 'settings')
  const decisions = pending === undefined ? 0 : itemsFrom(pending.items, 'checkup', scope).length
  const isDecisionsShown = useDecisionsShown(decisions > 0, scope)
  if (!isGovernanceEnabled) {
    return <div className="pm-subpage"><SummaryCard title={t('settings.governanceOff')} /></div>
  }
  const layer = scope.kind === 'all' ? undefined : health?.layers.find(l => sameScope(l.layer, scope))
  const entry = scope.kind === 'all' ? undefined : checkups?.scopes.find(s => sameScope(s.scope, scope))
  // 这个项目没有记忆：概览卡只写一句，不出健康分明细；有体检交来的事时「需要你决策的事」照常出
  // 同体检的口径（坏文件、列不出的目录也算有）：没有记忆时点「立即体检」只弹说明；体检视图还没读到时先不画「⋯」
  const isEmpty = isScopeEmpty(checkups, scope)
  const isNoMemories = isEmpty === true
  const hasDecisionBlock = !isNoMemories || isDecisionsShown

  /** unread：读不到的那份视图，标题下写它的原因（出错的原话、没生成、版本过期）。 */
  const summarize = (): Summary & { unread?: ViewState<unknown> } => {
    if (isNoMemories) return emptySummary(scope, runs, t)
    if (checkups !== undefined && health !== undefined) {
      const input = { checkups, runs, seen, nav, canOpenSettings, isPendingIncomplete: pending?.isIncomplete === true, now, t }
      if (scope.kind === 'all') return allSummary({ ...input, projectCount: checkupProjectCount })
      if (entry !== undefined && layer !== undefined) return scopeSummary({ ...input, scope, entry, layer })
    }
    // 两份视图有一份还在读就写正在读；都读完了还缺（出错、没生成、版本过期，或健康视图里没有列不出目录的项目）是读不到
    const isLoading = (health === undefined && isViewLoading(healthState)) || (checkups === undefined && isViewLoading(checkupsState))
    const lines = scope.kind === 'all' ? [eachLine(checkupProjectCount, t)] : []
    return isLoading ? { title: t('view.loading'), lines } : { title: t('checkup.page.unread'), lines, unread: health === undefined ? healthState : checkupsState }
  }
  const { title, lines, unread } = summarize()

  return (
    <div className="pm-subpage">
      <SummaryCard
        title={title}
        lines={<><SummaryLines lines={lines} />{unread === undefined ? null : <ViewMessage state={unread} idle={null} className="pm-summary-sub" />}</>}
        isLive
        actions={(
          <>
            <RunCheckup scope={scope} runs={runs} checkups={checkups} projectCount={checkupProjectCount} isEmpty={isNoMemories} />
            {isEmpty !== false || runs.busyScope(scope) !== undefined ? null : <FullRecheck scope={scope} runs={runs} />}
          </>
        )}
      />
      {!hasDecisionBlock ? null : <DecisionBlock
        nav={nav}
        session={session}
        scope={scope}
        source="checkup"
        pendingState={pendingState}
        checkups={checkups}
        seen={seen}
        now={now}
        // 在体检页点开任一档也算看过这次结果（同在待处理页看过）；正在体检这个范围时卡上写的是进行中，不记
        onTierOpen={() => {
          if (checkups === undefined || runs.busyScope(scope) !== undefined) return
          markSeen(checkups, unseenResults(scope, seen, checkups))
        }}
      />}
      {layer === undefined || isNoMemories ? null : <HealthDetail scopeHealth={layer} entry={entry} />}
    </div>
  )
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
            <span className="pm-health-score">{score === 'secret' ? t('status.unscored') : t(unscoredKey([entry]))}</span>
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
.pm-health-score { font-size: 14px; line-height: 1.5; }
.pm-health-total { flex: 1 1 0; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); text-align: right; }
.pm-health-deductions {
  list-style: none; display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0 16px 12px;
  font-size: 12px; line-height: 1.5; color: var(--pm-text-2);
}
`
