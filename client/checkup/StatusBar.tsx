/**
 * 记忆页状态条（DESIGN.md Scope Status Bar）：只放信息、不放按钮。
 * - 项目 / 全局：首行分数和分档（有密钥不打分）；第二行条数 · 上次体检 · 下次自动体检 · 分数怎么来的 ⌄，
 *   展开列出规则检查、内容检查、新鲜度各扣几分、包括哪些问题（扣 0 分的不列，都是 0 写「没有扣分」）。
 *   上次体检的内容检查没覆盖全（见 coverage.ts）时，第二行下面另起一行写覆盖，首行不说「良好」，只说查过的部分。
 * - 「全部」：不打总分，首行写哪些范围要处理；第二行写范围数、总条数、最近一次体检和自动体检概况。
 * - 体检在配置文件里关闭：只写条数。
 * - 结果行（aria-live）：体检进行中写正在体检谁；完成后写新增几条（链接跳到第一条带「新」的条目）、用量和说明，
 *   这次内容检查没覆盖全时只说查过的部分，一批都没轮到时写「这次没轮到」；
 *   看过这个范围的处理视图后离开再回来就收起（记录见 seen.ts）；自动体检没做完、默认模型用不了时写原因和什么时候再试；
 *   本窗口的手动体检没做成写原因。「全部」写「全部」手动体检的结果，另把没看过的自动体检结果按范围合计成一行。
 * 进行中和手动体检没做成读标题行同一份 useCheckupRuns。
 */
import { isValidElement, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  checkupKey, isCoverageClear, sameScope, SCOPE_KEYS, uncheckedCount,
  type CheckupCause, type CheckupResult, type CheckupView, type DreamsCoverage, type HealthView, type Scope,
} from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { baseName, formatDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { allScopesSub, scopeLabel, type MemoryView, type NavStore, type NewItemJump, type PageScope } from '../nav.ts'
import { Icon } from '../ui/Icon.tsx'
import { useHeightTransition, withRollingNumber } from '../ui/motion.tsx'
import { StatusMarker, type MarkerKind } from '../ui/StatusMarker.tsx'
import { coverageParts } from './coverage.ts'
import { DREAMS_ALERT_STATES, hasMemories, isDreamsScope, isDreamsUnreadable, offDefaultScopes } from './dreams-duty.ts'
import { isDreamsHolding, type CheckupRuns, type RunFailure } from './runs.ts'
import { checkupResults, isResultSeen, markSeen, type Seen, type SeenMark } from './seen.ts'
import { frequencyText } from './TitleControls.tsx'

type ScopeHealth = HealthView['layers'][number]
type ScopeEntry = CheckupView['scopes'][number]

/** 分数能不能写：有密钥不打分；从没体检过也不写，只有规则检查的分数会让人误以为体检过了。 */
export function scoreOf(health: ScopeHealth | undefined): number | 'secret' | undefined {
  if (health === undefined) return undefined
  if (health.gate.secret || health.score === null) return 'secret'
  return health.lastCheckupAt === null ? undefined : health.score
}

const TIER_MARKER = { green: 'ok', amber: 'pending', red: 'error' } as const satisfies Record<ScopeHealth['tier'], MarkerKind>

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

/** 宿主错误码 → 原因（模型用不了的六个码见 gui/contract.ts 的 MODEL_UNAVAILABLE_HOST_CODES，其余是宿主模型调用的稳定错误码）。 */
export const HOST_CODE_CAUSE: Readonly<Record<string, LocaleKey>> = {
  ACCOUNT_SIGN_IN_REQUIRED: 'checkup.cause.signIn',
  ACCOUNT_TOKEN_INVALID: 'checkup.cause.tokenInvalid',
  MISSING_CREDENTIAL: 'checkup.cause.missingCredential',
  INVALID_CREDENTIAL: 'checkup.cause.invalidCredential',
  AUTH: 'checkup.cause.auth',
  NO_ADAPTER: 'checkup.cause.noAdapter',
  QUOTA: 'checkup.cause.quota',
  RATE_LIMIT: 'checkup.cause.rateLimit',
  TIMEOUT: 'checkup.cause.timeout',
  TRANSPORT: 'checkup.cause.transport',
  SERVER: 'checkup.cause.server',
  CONTEXT_WINDOW_EXCEEDED: 'checkup.cause.contextWindow',
}
const CAUSE_KIND = {
  'no-default-model': 'checkup.cause.noDefaultModel',
  'model-error': 'checkup.cause.modelError',
  'unparseable': 'checkup.cause.unparseable',
  'error': 'checkup.cause.error',
} as const satisfies Record<CheckupCause['kind'], LocaleKey>

/** 原因按插件自己的 code、宿主错误码、再按 kind 写成界面文案；宿主原话（message）不进正文，由调用方放进悬停提示。 */
export function causeText(cause: CheckupCause, t: Translate): string {
  if (cause.code === 'selection-unreadable') return t('checkup.cause.selectionUnreadable')
  const byCode = cause.hostCode === undefined ? undefined : HOST_CODE_CAUSE[cause.hostCode]
  return t(byCode ?? CAUSE_KIND[cause.kind])
}


/** 扣分保留一位小数（不足 0.1 的写 0.1，免得列出来却写 0）。 */
function formatPoints(points: number): string {
  return String(Math.max(0.1, Math.round(points * 10) / 10))
}

const Sep = () => <i className="pm-sep" aria-hidden="true">·</i>

/** 用 · 连起来的几段。点跟着前一段：首行（flex）折行时点留在行尾，不落到下一行行首。 */
function joined(parts: readonly ReactNode[]): ReactNode {
  return parts.map((part, i) => <span key={i}>{part}{i < parts.length - 1 ? <Sep /> : null}</span>)
}

/**
 * 待处理视图的状态：complete = 就绪且读全；incomplete = 就绪但待决账本没读全，件数只是读到的；
 * unready = 还没就绪（加载中、出错、没生成、版本过期），件数无从谈起。后两种都不下「没有要你决定的事」的结论。
 */
export type PendingReadiness = 'complete' | 'incomplete' | 'unready'

export function StatusBar({ scope, view, nav, runs, seen, health, checkups, isGovernanceEnabled, memoryCount, projectCount, needs, pendingState = 'complete' }: {
  scope: PageScope
  view: MemoryView
  nav: NavStore
  runs: CheckupRuns
  /** 进入这个范围时读的「看过」记录（记忆页给出）。 */
  seen: Seen
  /** 健康视图；项目和全局的分数、扣分取它。 */
  health: HealthView
  checkups: CheckupView | undefined
  isGovernanceEnabled: boolean
  /** 这个范围的记忆条数（「全部」是总数）。 */
  memoryCount: number
  /** 「全部」第二行的「N 个项目和全局」。 */
  projectCount: number
  /** 「全部」首行：各范围（左栏的顺序）要处理的件数和有没有密钥。 */
  needs: ReadonlyArray<{ scope: Scope; todo: number; hasSecret: boolean }>
  /** 待处理视图的状态（见 PendingReadiness）；缺省按就绪且读全。 */
  pendingState?: PendingReadiness
}) {
  const t = useT()
  const now = Date.now()
  const count = t(memoryCount === 1 ? 'checkup.status.count.one' : 'checkup.status.count', { n: formatNumber(memoryCount) })
  const allCount = () => t(memoryCount === 1 ? 'checkup.status.all.count.one' : 'checkup.status.all.count', {
    scopes: allScopesSub(projectCount, t),
    n: formatNumber(memoryCount),
  })

  if (!isGovernanceEnabled) {
    return (
      <section className="pm-status" aria-label={t('status.label')}>
        <p className="pm-status-line"><span className="pm-status-soft">{scope.kind === 'all' ? allCount() : count}</span></p>
      </section>
    )
  }
  const result = <ResultRow scope={scope} isTodoView={view === 'todo'} nav={nav} runs={runs} seen={seen} checkups={checkups} now={now} />
  if (scope.kind === 'all') {
    // 「全部」体检不查记忆删光的项目（不可体检），它们的上次体检不算进来
    const lastAt = Math.max(...(checkups?.scopes.filter(s => s.isCheckable) ?? health.layers).map(s => s.lastCheckupAt ?? -Infinity))
    const meta = [allCount()]
    if (Number.isFinite(lastAt)) meta.push(t('checkup.status.last', { date: formatDay(lastAt, now, t) }))
    if (checkups !== undefined) meta.push(...autoSummary(checkups, t))
    // 读不全且一条都没读到时首行不画标记，下面几行不缩进去对一个不存在的标记
    const isPlain = pendingState === 'incomplete' && needs.every(n => n.todo === 0)
    return (
      <section className={isPlain ? 'pm-status pm-status--plain' : 'pm-status'} aria-label={t('status.label')}>
        <AllHeadline needs={needs} pendingState={pendingState} />
        <p className="pm-status-meta">{joined(meta)}</p>
        {result}
      </section>
    )
  }
  const scopeHealth = health.layers.find(l => sameScope(l.layer, scope))
  const entry = checkups?.scopes.find(s => sameScope(s.scope, scope))
  return <ScopeStatus scopeHealth={scopeHealth} entry={entry} count={count} now={now} result={result} pendingState={pendingState} />
}

/** 项目 / 全局：首行分数、第二行、分数怎么来的，最后是结果行。 */
function ScopeStatus({ scopeHealth, entry, count, now, result, pendingState }: {
  scopeHealth: ScopeHealth | undefined
  entry: ScopeEntry | undefined
  count: string
  now: number
  result: ReactNode
  pendingState: PendingReadiness
}) {
  const t = useT()
  const whyId = useId()
  const [isWhyOpen, setWhyOpen] = useState(false)
  const score = scoreOf(scopeHealth)
  const lastAt = entry?.lastCheckupAt ?? scopeHealth?.lastCheckupAt ?? null
  const isDreams = isDreamsScope(entry?.checkupDuty)
  const meta: ReactNode[] = [count]
  // 梦境范围：上次体检确知是手动的才写明手动；开梦境前的自动体检、看不出谁发起的照常写「上次体检」
  if (lastAt !== null) meta.push(t(isDreams && entry?.lastCheckupBy === 'manual' ? 'checkup.status.lastManual' : 'checkup.status.last', { date: formatDay(lastAt, now, t) }))
  // 到期和下次自动体检只在普通范围写（职责看不出的不写）；没做完、模型用不了时由结果行说什么时候再试，这里不再说「马上在后台查」
  if (entry !== undefined && entry.checkupDuty === 'full' && entry.frequency !== 'manual' && entry.failure === null && entry.modelUnavailable === null) {
    if (entry.isDue) meta.push(t('checkup.status.due'))
    else if (entry.nextCheckupAt !== null) meta.push(t('checkup.status.next', { time: formatDayTime(entry.nextCheckupAt, now, t) }))
  }
  const dreams = entry === undefined ? undefined : dreamsStatus(entry, now, t)
  if (dreams !== undefined) meta.push(dreams)
  if (typeof score === 'number') {
    meta.push(
      <button type="button" className="pm-status-why" aria-expanded={isWhyOpen} aria-controls={isWhyOpen ? whyId : undefined} onClick={() => { setWhyOpen(!isWhyOpen) }}>
        {t('checkup.status.why')}
        <Icon name="chevronDownMedium" size={12} />
      </button>,
    )
  }
  const deductions = scopeHealth === undefined ? [] : DEDUCTIONS.filter(d => scopeHealth.deductions[d].points > 0)
  // 待处理没就绪或没读全时，不画表示正常的绿点、不写它的分档文字：分数照常，读全与否另起一行说
  const isOkWithheld = pendingState !== 'complete' && scopeHealth?.tier === 'green'
  // 首行没有标记（还没打分、绿点不画）时，下面几行不缩进去对一个不存在的标记
  const isPlain = score !== 'secret' && (score === undefined || scopeHealth === undefined || isOkWithheld)
  const coverage = scopeHealth?.coverage
  const isPartial = !isCoverageClear(coverage)
  return (
    <section className={isPlain ? 'pm-status pm-status--plain' : 'pm-status'} aria-label={t('status.label')}>
      <p className="pm-status-line">
        {score === 'secret'
          ? (
            <>
              <span className="pm-status-mark"><StatusMarker kind="secret" /></span>
              {t('status.unscored')}<Sep /><span className="pm-status-soft">{t('status.secretFirst')}</span>
            </>
          )
          : score === undefined || scopeHealth === undefined
            ? <span className="pm-status-soft">{t('health.unscored')}</span>
            : isOkWithheld
              ? <span>{withRollingNumber(slot => t('health.score', { score: slot }), score, formatNumber(score))}</span>
              : (
                <>
                  <span className="pm-status-mark"><StatusMarker kind={TIER_MARKER[scopeHealth.tier]} /></span>
                  {/* 包一层：首行是 flex，裸文字段开头的空格会被吞掉，「98 分」变成「98分」 */}
                  <span>{withRollingNumber(slot => t('health.score', { score: slot }), score, formatNumber(score))}</span><Sep /><span className="pm-status-soft">{t(scopeHealth.tier === 'green' && isPartial ? 'health.tier.green.partial' : `health.tier.${scopeHealth.tier}`)}</span>
                </>
              )}
      </p>
      <p className="pm-status-meta">{joined(meta)}</p>
      {isPartial ? <p className="pm-status-meta pm-status-coverage">{joined(coverageParts(coverage!, now, t))}</p> : null}
      {pendingState === 'incomplete' ? <p className="pm-status-meta">{t('checkup.status.incomplete')}</p> : null}
      {isWhyOpen && scopeHealth !== undefined
        ? (
          <ul id={whyId} className="pm-status-deductions" aria-label={t('checkup.status.why')}>
            {deductions.length === 0
              ? <li>{t('checkup.status.noDeduction')}</li>
              : deductions.map((d) => {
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
      {result}
    </section>
  )
}

/**
 * 「全部」首行：哪些范围要处理（有密钥的写「有密钥要先处理」），标记取最急的；都没有时绿圆点「没有要你决定的事」。
 * 待决账本没读全时不下「没有」的结论：读到的照写，后面跟读不全的那句（普通次文字）；一条都没读到时只写那句、不带标记。
 * 待处理视图没就绪时什么都读不到，也不下结论：这一行留空。
 */
function AllHeadline({ needs, pendingState }: { needs: ReadonlyArray<{ scope: Scope; todo: number; hasSecret: boolean }>; pendingState: PendingReadiness }) {
  const t = useT()
  const busy = needs.filter(n => n.todo > 0)
  const incomplete = pendingState === 'incomplete' ? <span className="pm-status-soft">{t('checkup.status.incomplete')}</span> : null
  if (busy.length === 0 && pendingState === 'unready') return null
  if (busy.length === 0 && incomplete !== null) return <p className="pm-status-line">{incomplete}</p>
  if (busy.length === 0) {
    return (
      <p className="pm-status-line">
        <span className="pm-status-mark"><StatusMarker kind="ok" /></span>{t('checkup.status.all.clear')}
      </p>
    )
  }
  const phrase = ({ scope, hasSecret }: (typeof busy)[number]) => scope.kind === 'global'
    ? t(hasSecret ? 'checkup.status.all.secret.global' : 'checkup.status.all.todo.global')
    : t(hasSecret ? 'checkup.status.all.secret' : 'checkup.status.all.todo', { name: baseName(scope.workspacePath) })
  return (
    <p className="pm-status-line">
      <span className="pm-status-mark"><StatusMarker kind={busy.some(n => n.hasSecret) ? 'secret' : 'pending'} /></span>
      {joined([...busy.map((n, i) => (i === 0 ? phrase(n) : <span className="pm-status-soft">{phrase(n)}</span>)), ...(incomplete === null ? [] : [incomplete])])}
    </p>
  )
}

/** 「全部」末尾按名字列的上限：超过只报个数。 */
const NAMED_LIMIT = 3

/**
 * 「全部」第二行末尾的自动体检概况（一段或几段）：默认频率，单独设置的、开了梦境的范围各自 3 个以内写名字，超过写个数；
 * 全是仅手动且没有这两类时不写；所有范围都开了梦境时只写一句。两类的口径见 dreams-duty.ts（有记忆的范围）。
 */
function autoSummary(view: CheckupView, t: Translate): string[] {
  if (isDreamsUnreadable(view)) return [t('checkup.status.dreams.unreadable')]
  const { own, dreams } = offDefaultScopes(view)
  const listed = view.scopes.filter(hasMemories)
  if (dreams.length > 0 && dreams.length === listed.length) {
    return [t(listed.every(s => s.scope.kind === 'global') ? 'checkup.status.all.dreamsGlobal' : 'checkup.status.all.dreamsEverywhere')]
  }
  const frequency = view.defaultFrequency
  const names = (list: typeof own) => list.map(s => scopeLabel(s.scope, t)).join(t('checkup.status.listSep'))
  const hasGlobal = (list: typeof own) => list.some(s => s.scope.kind === 'global')
  const parts: string[] = []
  if (own.length > 0 && own.length <= NAMED_LIMIT) {
    parts.push(frequency === 'manual'
      ? t('checkup.status.all.manualOwn', { names: names(own) })
      : t('checkup.status.all.autoOwn', { frequency: frequencyText(frequency, t), names: names(own) }))
  } else if (own.length > 0 || dreams.length > 0) {
    parts.push(frequency === 'manual' ? t('checkup.status.all.manualBare') : t('checkup.status.all.autoBare', { frequency: frequencyText(frequency, t) }))
    if (own.length > 0) parts.push(t(hasGlobal(own) ? 'checkup.status.all.ownCountScopes' : 'checkup.status.all.ownCount', { n: formatNumber(own.length) }))
  } else if (frequency !== 'manual') {
    parts.push(t('checkup.status.all.auto', { frequency: frequencyText(frequency, t) }))
  }
  if (dreams.length > 0 && dreams.length <= NAMED_LIMIT) parts.push(t('checkup.status.all.dreams', { names: names(dreams) }))
  else if (dreams.length > 0) parts.push(t(hasGlobal(dreams) ? 'checkup.status.all.dreamsCountScopes' : 'checkup.status.all.dreamsCount', { n: formatNumber(dreams.length) }))
  return parts
}

const DREAMS_STATUS_KEY = {
  ok: 'checkup.status.dreams.ok',
  stale: 'checkup.status.dreams.stale',
  never: 'checkup.status.dreams.never',
  incomplete: 'checkup.status.dreams.incomplete',
  failed: 'checkup.status.dreams.failed',
  quota: 'checkup.status.dreams.quota',
  unknown: 'checkup.status.dreams.unknown',
  unreadable: 'checkup.status.dreams.unreadable',
} as const satisfies Record<DreamsCoverage, LocaleKey>

/**
 * 单个范围第二行里梦境的检查状态：梦境范围按取值写一句（缺取值按看不出来），要你知道的三种带琥珀圆点；
 * 梦境设置读不到时不论职责都写那一句。其余不写。正常、很久没查成两种带上次查成的日期，没有日期时换不带日期的写法。
 */
function dreamsStatus(entry: ScopeEntry, now: number, t: Translate): ReactNode {
  const coverage = entry.dreamsCoverage === 'unreadable' ? 'unreadable' : isDreamsScope(entry.checkupDuty) ? entry.dreamsCoverage ?? 'unknown' : undefined
  if (coverage === undefined) return undefined
  const at = entry.dreamsCheckedAt
  const text = at === undefined && coverage === 'ok' ? t('checkup.status.dreams.okUndated')
    : at === undefined && coverage === 'stale' ? t('checkup.status.dreams.staleUndated')
      : t(DREAMS_STATUS_KEY[coverage], at === undefined ? undefined : { date: formatDay(at, now, t) })
  return (
    <span className="pm-status-dreams">
      {DREAMS_ALERT_STATES.has(coverage) ? <StatusMarker kind="pending" /> : null}
      {text}
    </span>
  )
}

function runningText(scope: PageScope, t: Translate): string {
  return scope.kind === 'all' ? t('checkup.result.running.all')
    : scope.kind === 'global' ? t('checkup.result.running.global')
      : t('checkup.result.running.workspace', { name: baseName(scope.workspacePath) })
}

function organizingText(scope: PageScope, t: Translate): string {
  return scope.kind === 'workspace' ? t('checkup.result.organizing.workspace', { name: baseName(scope.workspacePath) }) : t('checkup.result.organizing.global')
}

function failureText(failure: RunFailure, t: Translate): string {
  // 什么都没执行的几种：和面板同一句原因，前面写「这次没能体检」，不写错误码和原话
  if (failure.notRun !== undefined) return t('checkup.result.notRun', { reason: t(NOT_RUN_KEYS[failure.notRun]) })
  // 连接断了、结果不明：体检可能已经做完，和面板同一句中性说法，不写「体检没有完成」
  if (failure.code === 'outcome-unknown') return t('command.outcomeUnknown')
  return failure.code === 'llm-unavailable' ? t('checkup.result.llmUnavailable')
    : failure.code === 'selection-unreadable' ? t('checkup.result.selectionUnreadable')
      : failure.code === 'governance-disabled' ? t('settings.governanceOff')
        : t('checkup.result.failed', { detail: failure.detail ?? failure.code })
}

/** 一行结果：p，原话（宿主的 message）放进悬停提示。 */
function Line({ children, title, isSoft = false }: { children: ReactNode; title?: string | undefined; isSoft?: boolean }) {
  return <p className={isSoft ? 'pm-status-result-line pm-status-soft-line' : 'pm-status-result-line'} title={title}>{children}</p>
}

/**
 * 结果行。按进入这个范围（换范围、重开页面）时读的「看过」记录显示，同一范围里切视图不重读；在处理视图里显示过的结果
 * 随即记为看过，换范围再回来就收起。链接只写导航目标，处理视图负责跳到第一条带「新」的条目。
 */
function ResultRow({ scope, isTodoView, nav, runs, seen, checkups, now }: {
  scope: PageScope
  isTodoView: boolean
  nav: NavStore
  runs: CheckupRuns
  seen: Seen
  checkups: CheckupView | undefined
  now: number
}) {
  const t = useT()
  const shown = useRef<SeenMark[]>([])
  shown.current = []
  // 「正在体检」换成结果、结果收起时高度跟着过渡；挂载之后才出现的行淡入
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.setAttribute('data-live', '') }, [])
  useEffect(() => {
    if (isTodoView && checkups !== undefined) markSeen(checkups, shown.current)
  })
  const key = checkupKey(scope)
  const jump = (to: NewItemJump, target?: Scope) => {
    nav.update({ view: 'todo', newItem: to, memoryId: undefined, ...(target !== undefined ? { scope: target } : {}) })
  }
  const link = (text: string, onClick: () => void) => <button type="button" className="pm-link" onClick={onClick}>{text}</button>

  const lines: ReactNode[] = []
  const busy = runs.busyScope(scope)
  if (busy !== undefined) {
    // 本窗口在整理索引、占着范围的是记忆梦境，都照实写
    const text = runs.isOrganizing(busy) ? organizingText(busy, t) : isDreamsHolding(checkups, busy) ? t('dreams.status.runningBar') : runningText(busy, t)
    lines.push(<Line key="running" isSoft>{text}</Line>)
    // 页面取不回这次体检的结果、范围仍显示在体检（服务端那次可能还在跑）：两件事都写，不让运行中那行盖住页面已经不再等结果
    const failure = runs.failure(scope)
    if (failure?.code === 'outcome-unknown') lines.push(<Line key="manual-failed">{failureText(failure, t)}</Line>)
  } else {
    const failure = runs.failure(scope)
    if (failure !== undefined) lines.push(<Line key="manual-failed" title={failure.notRun === undefined && failure.code !== 'outcome-unknown' ? failure.detail : undefined}>{failureText(failure, t)}</Line>)
    if (scope.kind === 'all') {
      const all = checkups?.allResult ?? null
      if (all !== null && !isResultSeen(seen, all.checkupId, key)) {
        shown.current.push({ checkupId: all.checkupId, scope: key })
        // 有范围这次没覆盖全：不说「没有发现新问题」；有范围没读全：写出来。
        // 这次各范围的结果按体检标识拼回：有可体检的范围最近一次结果已经不是这次的（之后又单独查过），这次的覆盖拼不全，也不说
        const subs = checkupResults(checkups).filter(({ scope: s, result }) => s !== SCOPE_KEYS.all && result.checkupId === all.checkupId)
        const isWhole = (checkups?.scopes ?? []).every(s => !s.isCheckable || s.lastResult?.checkupId === all.checkupId)
        const isPartial = !isWhole || subs.some(({ result }) => !isCoverageClear(result.coverage))
        const isReadIncomplete = subs.some(({ result }) => result.coverage?.isReadComplete === false)
        lines.push(...resultLines(all, 'all', isPartial, isReadIncomplete))
      }
      // 还没看过的自动体检结果：在那个范围、在「全部」看过的都不算
      const autos = checkupResults(checkups).filter(({ scope: s, result }) => s !== SCOPE_KEYS.all && result.by === 'auto'
        && !isResultSeen(seen, result.checkupId, s) && !isResultSeen(seen, result.checkupId, key))
      const sum = (pick: (r: CheckupResult) => number) => autos.reduce((n, { result }) => n + pick(result), 0)
      const pendingN = sum(r => r.added.pending + (r.globalAdded?.pending ?? 0))
      const adviceN = sum(r => r.added.advice + (r.globalAdded?.advice ?? 0))
      if (pendingN + adviceN > 0) {
        for (const { result } of autos) shown.current.push({ checkupId: result.checkupId, scope: key })
        const parts: ReactNode[] = []
        if (pendingN > 0) parts.push(link(t('checkup.result.autoNewTodo', { n: formatNumber(pendingN) }), () => { jump('todo') }))
        if (adviceN > 0) {
          parts.push(link(t(pendingN > 0 ? 'checkup.result.autoNewAdvice' : 'checkup.result.autoNewAdviceOnly', { n: formatNumber(adviceN) }), () => { jump('advice') }))
        }
        lines.push(<Line key="auto">{joined(parts)}</Line>)
      }
    } else {
      const entry = checkups?.scopes.find(s => sameScope(s.scope, scope))
      // 仅手动的范围不会自动重试，梦境范围不跑自动体检：失败行和「模型用不了」一样不写
      const isAutoQuiet = entry?.frequency === 'manual' || isDreamsScope(entry?.checkupDuty)
      // 职责看不出（缺字段、梦境设置读不到）时不说自动体检的事：失败后什么时候再试、模型用不了都不写，同不写下次自动体检
      const isAutoSilent = isAutoQuiet || entry?.checkupDuty !== 'full'
      if (entry?.failure != null && !isAutoSilent) {
        const { cause, retryAt, isRetryLimitReached } = entry.failure
        const time = formatDayTime(retryAt, now, t)
        lines.push(
          <Line key="auto-failed" title={cause.message}>
            {t(isRetryLimitReached ? 'checkup.result.autoFailed.next' : 'checkup.result.autoFailed.retry', { cause: causeText(cause, t), time })}
          </Line>,
        )
      }
      // 用不了的是自动体检选的模型时照实说，不说成默认模型
      if (entry?.modelUnavailable != null && !isAutoSilent) {
        lines.push(
          <Line key="model" title={entry.modelUnavailable.message}>
            {t(entry.modelUnavailable.isSelectedModel === true ? 'checkup.result.modelUnavailable.selected' : 'checkup.result.modelUnavailable', { cause: causeText(entry.modelUnavailable, t) })}
          </Line>,
        )
      }
      const last = entry?.lastResult ?? null
      if (last !== null && !isResultSeen(seen, last.checkupId, key)) {
        shown.current.push({ checkupId: last.checkupId, scope: key })
        lines.push(...resultLines(last, key, !isCoverageClear(last.coverage)))
      }
    }
  }

  /**
   * 一次结果：首行新增几条（链接）· 全局新增 · 用量；说明各占一行。isPartial：内容检查没覆盖全，没有新增时只说查过的部分；
   * 有没查的、一批都没轮到时写「这次没轮到」。isReadIncomplete：有记忆没读出来（「全部」按各范围的覆盖汇总），另起一行说。
   */
  function resultLines(result: CheckupResult, lineKey: string, isPartial: boolean, isReadIncomplete = result.coverage?.isReadComplete === false): ReactNode[] {
    const parts: ReactNode[] = []
    if (result.added.pending > 0) parts.push(link(t('checkup.result.newTodo', { n: formatNumber(result.added.pending) }), () => { jump('todo') }))
    if (result.added.advice > 0) parts.push(link(t('checkup.result.newAdvice', { n: formatNumber(result.added.advice) }), () => { jump('advice') }))
    const globalN = (result.globalAdded?.pending ?? 0) + (result.globalAdded?.advice ?? 0)
    if (globalN > 0) parts.push(link(t('checkup.result.newGlobal', { n: formatNumber(globalN) }), () => { jump('any', { kind: 'global' }) }))
    const head = (
      <Line key={`${lineKey}:head`}>
        {t(result.by === 'auto' ? 'checkup.result.autoDone' : 'checkup.result.done')}
        {parts.length > 0 ? joined(parts)
          : result.coverage?.stopped === 'not-reached' && uncheckedCount(result.coverage) > 0 ? t('checkup.result.notReached')
            : t(isPartial ? 'checkup.result.nothingNew.partial' : 'checkup.result.nothingNew')}
        {result.usageTokens !== undefined
          // 用量连同前面的分隔点不拆行：放不下时整段折到下一行
          ? <span className="pm-status-usage"><Sep />{t('checkup.result.usage', { n: formatNumber(result.usageTokens) })}</span>
          : null}
      </Line>
    )
    // 「全部」体检里同一说明可能来自几个作用域（原因各不相同），同一说明码只写一行
    const notes = result.notes.filter((n, i) => result.notes.findIndex(m => m.code === n.code) === i).flatMap(({ code, cause }): ReactNode[] => {
      const text = code === 'semantic-failed'
        ? cause === undefined ? t('checkup.result.note.semanticFailed.bare') : t('checkup.result.note.semanticFailed', { cause: causeText(cause, t) })
        : code === 'model-unavailable'
          ? cause === undefined ? t('checkup.result.note.modelUnavailable.bare') : t('checkup.result.note.modelUnavailable', { cause: causeText(cause, t) })
          : code === 'semantic-batched' ? t('checkup.result.note.semanticBatched')
            // 指令文件读取失败（没有指令文件不算）、太长被截断时各说一句；读取失败的原因在 title 里
            : code === 'baseline-missing' ? t('checkup.result.note.baselineMissing')
              : code === 'baseline-truncated' ? t('checkup.result.note.baselineTruncated') : undefined
      return text === undefined ? [] : [<Line key={`${lineKey}:${code}`} title={cause?.message}>{text}</Line>]
    })
    // 这次没写完成记录（读不全、批失败、模型用不了）：覆盖一行还是上次的，原因和没查到的条数写在这里；没轮到的在首行没有新增时由首行说
    const coverage = result.coverage
    const stops: ReactNode[] = []
    if (isReadIncomplete) stops.push(<Line key={`${lineKey}:read-incomplete`}>{t('checkup.result.note.readIncomplete')}</Line>)
    if (coverage !== undefined) {
      const unchecked = uncheckedCount(coverage)
      const isNotReached = coverage.stopped === 'not-reached'
      if (isNotReached && parts.length > 0 && unchecked > 0) stops.push(<Line key={`${lineKey}:not-reached`}>{t('checkup.result.note.notReached')}</Line>)
      const isRecordless = !coverage.isReadComplete || coverage.stopped === 'batch-failed' || coverage.stopped === 'model-unavailable'
      if (isRecordless && !isNotReached && unchecked > 0) {
        stops.push(<Line key={`${lineKey}:unchecked`}>{t(unchecked === 1 ? 'checkup.result.note.unchecked.one' : 'checkup.result.note.unchecked', { n: formatNumber(unchecked) })}</Line>)
      }
    }
    // 自动体检选的模型用不了、改用了默认模型：说明里最后一行
    const fallback = result.modelFallback !== undefined ? [<Line key={`${lineKey}:model-fallback`}>{t('checkup.result.note.modelFallback')}</Line>] : []
    return [head, ...stops, ...notes, ...fallback]
  }

  useHeightTransition(box, lines.map(line => (isValidElement(line) ? line.key : '')).join('|'))
  return <div ref={box} className="pm-status-result" aria-live="polite">{lines}</div>
}

export const statusBarCss = `
.pm-status { display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg-block); }
.pm-status-line { display: flex; align-items: center; flex-wrap: wrap; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-status-mark { display: inline-flex; justify-content: center; width: 14px; margin-right: 8px; }
.pm-status-soft { font-weight: 400; }
.pm-status-meta, .pm-status-deductions, .pm-status-result { margin: 0; padding-left: 22px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-status-why {
  display: inline-flex; align-items: center; gap: 2px; padding: 0; border: 0; background: none;
  font: inherit; color: var(--pm-text-2); cursor: pointer;
}
.pm-status-why:hover { color: var(--pm-text); }
.pm-status-why svg { transition: transform 120ms ease; }
.pm-status-why[aria-expanded='true'] svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .pm-status-why svg { transition: none; } }
.pm-status--plain :is(.pm-status-meta, .pm-status-result) { padding-left: 0; }
.pm-status-deductions { list-style: none; display: flex; flex-direction: column; gap: 2px; margin-left: 22px; padding: 6px 0 0; border-top: .5px solid var(--pm-line); }
.pm-status-result { display: flex; flex-direction: column; gap: 2px; color: var(--pm-text); }
/* 结果行一直在 DOM 里（aria-live 要先在场），空着时不占状态条的行距 */
.pm-status-result:empty { margin-top: -6px; }
.pm-status-result-line { margin: 0; }
.pm-status-result[data-live] .pm-status-result-line { transition: opacity 200ms ease-out; }
@starting-style { .pm-status-result[data-live] .pm-status-result-line { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-status-result[data-live] .pm-status-result-line { transition: none; } }
.pm-status-soft-line { color: var(--pm-text-2); }
.pm-status-result .pm-link { font-size: 12px; }
.pm-status-usage { white-space: nowrap; }
/* 梦境检查状态前的琥珀圆点跟着文字走，长句照常折行 */
.pm-status-dreams .pm-marker { margin: -2px 6px 0 0; }
`
