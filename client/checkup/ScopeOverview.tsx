/**
 * 记忆页顶部概况：健康分｜待处理｜治理策略三格，跟着左栏选中的范围走。
 * - 健康分：项目和全局写分档圆点、分数、评语；有密钥只写红三角「暂不打分」；从没体检过写「还没体检过」；项目没有记忆写「暂无记忆」；
 *   健康视图里没有这个范围（记忆目录列不出）写「读不到」。
 *   待处理没就绪或没读全时不画表示正常的绿点、不写评语（同体检页概览卡的判断）。「全部」不打总分：有范围不打分时写红三角加
 *   「N 个项目暂不打分」（含全局写「N 个范围」，只有全局写「全局记忆」），其余写分数区间；都打了分只写区间。
 * - 待处理：三档各自的件数（两种来源都算），0 的档不写；三档都没有写「没有要你决定的事」；没读全时读到的照写、后面跟一句件数可能不全。
 * - 治理策略：没开梦境的是频率按钮（AutoCheckup，写「自动体检 每 7 天」或「手动体检」，点开改），后面跟上次体检（仅手动又没体检过写「还没体检过」）；
 *   开了写「记忆梦境 已开启」和上次运行，没有按钮。「全部」的按钮写默认值，第二行写开了梦境的范围数（同体检菜单的口径，只算有记忆的范围），没有就不出。
 */
import type { ReactNode, RefObject } from 'react'
import { checkupKey, isCoverageClear, PENDING_LEVELS, sameScope, type CheckupView, type HealthView, type PendingLevel, type Scope } from '../../src/gui/contract.ts'
import { formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { BorrowedSession } from '../gateway.ts'
import type { NavStore, PageScope } from '../nav.ts'
import { withRollingNumber } from '../ui/motion.tsx'
import { Overview } from '../ui/Overview.tsx'
import { StatusMarker, TIER, TIER_MARKER } from '../ui/StatusMarker.tsx'
import { AutoCheckup, effectiveFrequency } from './AutoCheckup.tsx'
import { isDreamsScope, isDreamsUnreadable, isScopeEmpty, offDefaultScopes } from './dreams-duty.ts'
import type { ScopeEntry } from './latest.ts'
import { SCORE_MARKER, scoreOf, unscoredKey } from './score.ts'

/**
 * 待处理视图的状态：loading = 还在读；unread = 读不到（出错、没生成、版本过期）；ready = 读到了，件数按档给出，
 * isIncomplete 时待决账本没读全，件数只是读到的。
 */
export type OverviewPending =
  | { kind: 'loading' }
  | { kind: 'unread' }
  | { kind: 'ready'; byLevel: Readonly<Record<PendingLevel, number>>; isIncomplete: boolean }

/** 记忆页顶部的概况条，内容跟着左栏选中的范围（「全部」、全局、项目）。体检在配置文件里关闭时记忆页不放它。 */
export function ScopeOverview({ scope, nav, session, health, checkups, pending, isLoading, strategyRef }: {
  scope: PageScope
  nav: NavStore
  session: BorrowedSession
  /** 健康视图；还没读到为 undefined。 */
  health: HealthView | undefined
  /** 体检视图；还没读到为 undefined。 */
  checkups: CheckupView | undefined
  pending: OverviewPending
  /** 没读到的视图是还在读（写「正在读取…」），还是读不到（出错、没生成、版本过期，写「读不到」）。 */
  isLoading: { health: boolean; checkups: boolean }
  /** 从别处跳到「治理策略」时焦点落在哪：频率按钮，没有按钮的落在小标题上。体检视图还在读时哪个都不是，跳转等它读完。 */
  strategyRef: RefObject<HTMLElement>
}) {
  const t = useT()
  const now = Date.now()
  const entry = scope.kind === 'all' ? undefined : entryOf(checkups, scope)
  const hasMenu = checkups !== undefined && !isDreamsScope(entry?.checkupDuty)
  return (
    <Overview
      label={t('checkup.overview.label')}
      cells={[
        {
          title: t('checkup.overview.health'),
          body: health === undefined ? notRead(isLoading.health, t)
            : isScopeEmpty(checkups, scope) === true ? <Soft>{t('checkup.overview.noMemories')}</Soft>
              // 健康视图里没有这个范围（记忆目录列不出的项目只在体检视图里）：读不到；体检视图还在读时可能是没有记忆的项目，先等它
              : scope.kind !== 'all' && !health.layers.some(l => sameScope(l.layer, scope)) ? notRead(isScopeEmpty(checkups, scope) === undefined && isLoading.checkups, t)
                : healthBody(scope, health, checkups, pending, t),
        },
        { title: t('checkup.overview.pending'), body: pendingBody(pending, t) },
        {
          title: t('checkup.overview.strategy'),
          titleRef: hasMenu || (checkups === undefined && isLoading.checkups) ? undefined : strategyRef as RefObject<HTMLParagraphElement>,
          body: checkups === undefined ? notRead(isLoading.checkups, t)
            : hasMenu
              ? (
                <>
                  {/* 换范围时收起菜单，清掉没生效的草稿和没存上的提示。按视图里同一个范围的键查和改频率：导航来的路径可能多一个末尾分隔符 */}
                  <AutoCheckup key={checkupKey(scope)} scope={entry?.scope ?? scope} nav={nav} session={session} view={checkups} triggerRef={strategyRef as RefObject<HTMLButtonElement>} />
                  {strategyNote(scope, entry, health, checkups, now, t)}
                </>
              )
              : dreamsStrategy(entry!, now, t),
        },
      ]}
    />
  )
}

const Soft = ({ children }: { children: ReactNode }) => <span className="pm-overview-soft">{children}</span>
/** 视图没读到：还在读写「正在读取…」，读不到写「读不到」。 */
const notRead = (isLoading: boolean, t: Translate) => <Soft>{t(isLoading ? 'view.loading' : 'count.unread')}</Soft>
/** 「全部」的补充一句：另起一行。 */
const Sub = ({ children }: { children: ReactNode }) => <span className="pm-overview-soft pm-overview-sub">{children}</span>

/** 体检视图里同一范围的那一项；体检视图没读到为 undefined。 */
const entryOf = (checkups: CheckupView | undefined, scope: Scope) => checkups?.scopes.find(s => sameScope(s.scope, scope))

function healthBody(scope: PageScope, health: HealthView, checkups: CheckupView | undefined, pending: OverviewPending, t: Translate): ReactNode {
  if (scope.kind === 'all') return allHealthBody(health, checkups, t)
  const layer = health.layers.find(l => sameScope(l.layer, scope))
  const score = scoreOf(layer, entryOf(checkups, scope))
  if (score === 'secret') return <><StatusMarker kind="secret" /><span>{t('status.unscored')}</span></>
  if (score === undefined || layer === undefined) return <Soft>{t(unscoredKey([entryOf(checkups, scope)]))}</Soft>
  const text = <span>{withRollingNumber(slot => t('health.score', { score: slot }), score, formatNumber(score))}</span>
  // 待处理没就绪或没读全时，不画表示正常的绿点、不写它的评语：分数照常
  if (layer.tier === 'green' && !(pending.kind === 'ready' && !pending.isIncomplete)) return text
  const tier = layer.tier === 'green' && !isCoverageClear(layer.coverage) ? 'health.tier.green.partial' : (`health.tier.${layer.tier}` as const)
  return <><StatusMarker kind={SCORE_MARKER[layer.tier]} />{text}<Soft>{t(tier)}</Soft></>
}

/** 「全部」：不打总分，写不打分的范围数和其余的分数区间。 */
function allHealthBody(health: HealthView, checkups: CheckupView | undefined, t: Translate): ReactNode {
  const scored = health.layers.map(l => ({ scope: l.layer, score: scoreOf(l, entryOf(checkups, l.layer)) }))
  const unscored = scored.filter(s => s.score === 'secret')
  const scores = scored.flatMap(s => (typeof s.score === 'number' ? [s.score] : []))
  const min = Math.min(...scores)
  const max = Math.max(...scores)
  if (unscored.length === 0) {
    if (scores.length === 0) return <Soft>{t(unscoredKey(scored.map(s => entryOf(checkups, s.scope))))}</Soft>
    return <span>{min === max ? t('health.score', { score: formatNumber(min) }) : t('checkup.overview.range', { min: formatNumber(min), max: formatNumber(max) })}</span>
  }
  const hasGlobal = unscored.some(s => s.scope.kind === 'global')
  const head = unscored.length === 1 && hasGlobal ? t('checkup.overview.unscored.global')
    : hasGlobal ? t('checkup.overview.unscored.scopes', { n: formatNumber(unscored.length) })
      : t(unscored.length === 1 ? 'checkup.overview.unscored.projects.one' : 'checkup.overview.unscored.projects', { n: formatNumber(unscored.length) })
  const rest = scores.length === 0 ? null
    : <Sub>{min === max ? t('checkup.overview.restOne', { score: formatNumber(min) }) : t('checkup.overview.rest', { min: formatNumber(min), max: formatNumber(max) })}</Sub>
  return <><StatusMarker kind="secret" /><span>{head}</span>{rest}</>
}

function pendingBody(pending: OverviewPending, t: Translate): ReactNode {
  if (pending.kind === 'loading') return <Soft>{t('view.loading')}</Soft>
  if (pending.kind === 'unread') return <Soft>{t('count.unread')}</Soft>
  const levels = PENDING_LEVELS.filter(level => pending.byLevel[level] > 0)
  const incomplete = pending.isIncomplete ? <Soft>{t('checkup.status.incomplete')}</Soft> : null
  if (levels.length === 0) return incomplete ?? <span>{t('checkup.status.all.clear')}</span>
  return (
    <>
      {levels.map(level => (
        <span key={level} className="pm-overview-tier">
          <StatusMarker kind={TIER_MARKER[level]} />
          <b>{formatNumber(pending.byLevel[level])}</b>
          <Soft>{t(TIER[level].label)}</Soft>
        </span>
      ))}
      {incomplete}
    </>
  )
}

const lastText = (at: number | null | undefined, now: number, t: Translate) => (at == null ? [] : [t('checkup.overview.last', { date: formatDay(at, now, t) })])

/** 频率按钮后面的灰字：上次体检，仅手动又没体检过写「还没体检过」；「全部」是第二行，写开了梦境的范围数。 */
function strategyNote(scope: PageScope, entry: ScopeEntry | undefined, health: HealthView | undefined, checkups: CheckupView, now: number, t: Translate): ReactNode {
  if (scope.kind === 'all') {
    const dreams = allDreamsPart(checkups, t)
    return dreams.length > 0 ? <Sub>{dreams.join(' · ')}</Sub> : null
  }
  // 没查完的体检只写结果、不写完成记录：一次都没查完过时用那次结果的日期，和概览卡说的是同一次
  const lastAt = entry?.lastCheckupAt ?? health?.layers.find(l => sameScope(l.layer, scope))?.lastCheckupAt ?? entry?.lastResult?.completedAt
  if (lastAt != null) return <Soft>{lastText(lastAt, now, t)}</Soft>
  return effectiveFrequency(checkups, entry?.scope ?? scope).frequency === 'manual' ? <Soft>{t('checkup.page.never')}</Soft> : null
}

/** 开了梦境的范围：没有按钮，写已开启和上次运行。没运行过、正在跑时没有「上次」：正在跑时 at 是这次开始的时刻。 */
function dreamsStrategy(entry: ScopeEntry, now: number, t: Translate): ReactNode {
  const run = entry.dreams?.run
  const last = lastText(run?.state === 'never' || run?.state === 'running' ? undefined : run?.at, now, t)
  return <><span>{t('checkup.overview.dreams')}</span><Soft>{[t('checkup.overview.dreamsOn'), ...last].join(' · ')}</Soft></>
}

/** 「全部」里开了梦境的范围：只有全局写「全局记忆」，含全局写「N 个范围」，否则「N 个项目」；梦境设置读不到时写那一句。 */
function allDreamsPart(view: CheckupView, t: Translate): string[] {
  if (isDreamsUnreadable(view)) return [t('checkup.status.dreams.unreadable')]
  const { dreams } = offDefaultScopes(view)
  if (dreams.length === 0) return []
  const hasGlobal = dreams.some(s => s.scope.kind === 'global')
  if (hasGlobal && dreams.length === 1) return [t('checkup.status.all.dreamsGlobal')]
  const key = hasGlobal ? 'checkup.status.all.dreamsCountScopes' : dreams.length === 1 ? 'checkup.status.all.dreamsCount.one' : 'checkup.status.all.dreamsCount'
  return [t(key, { n: formatNumber(dreams.length) })]
}
