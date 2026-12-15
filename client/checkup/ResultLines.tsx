/**
 * 体检的结果行和梦境检查状态（体检页概览卡里的小字行）：
 * - 结果行（aria-live）：体检进行中写正在体检谁；完成后写新增几件（链接跳到第一条带「新」的条目）、用量和说明，
 *   这次内容检查没覆盖全时只说查过的部分，一批都没轮到时写「这次没轮到」；看过之后离开再回来就收起（记录见 seen.ts）；
 *   自动体检没做完、默认模型用不了时写原因和什么时候再试；本窗口的手动体检没做成写原因。
 *   「全部」写「全部」手动体检的结果，另把没看过的自动体检结果按范围合计成一行。进行中和手动体检没做成读「立即体检」同一份 useCheckupRuns。
 * - 梦境检查状态：开了记忆梦境的范围，梦境里的体检查到哪了。
 */
import { isValidElement, useEffect, useRef, type ReactNode } from 'react'
import {
  checkupKey, isCoverageClear, sameScope, SCOPE_KEYS, uncheckedCount,
  type CheckupResult, type CheckupView, type DreamsCoverage, type Scope,
} from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { baseName, formatDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import type { NavStore, NewItemJump, PageScope } from '../nav.ts'
import { useHeightTransition } from '../ui/motion.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { causeText } from './cause.ts'
import { DREAMS_ALERT_STATES, isDreamsScope } from './dreams-duty.ts'
import { isDreamsHolding, type CheckupRuns, type RunFailure } from './runs.ts'
import { checkupResults, isResultSeen, unseenAutoResults, type Seen } from './seen.ts'

type ScopeEntry = CheckupView['scopes'][number]

const Sep = () => <i className="pm-sep" aria-hidden="true">·</i>

/** 用 · 连起来的几段。点跟着前一段：折行时点留在行尾，不落到下一行行首。 */
export function joined(parts: readonly ReactNode[]): ReactNode {
  return parts.map((part, i) => <span key={i}>{part}{i < parts.length - 1 ? <Sep /> : null}</span>)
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
 * 单个范围里梦境的检查状态（概览卡状态格下面那一行）：梦境范围按取值写一句（缺取值按看不出来），要你知道的三种带琥珀圆点；
 * 梦境设置读不到时不论职责都写那一句。其余不写。正常、很久没查成两种带上次查成的日期，没有日期时换不带日期的写法。
 */
export function dreamsStatus(entry: ScopeEntry, now: number, t: Translate): ReactNode {
  const coverage = entry.dreamsCoverage === 'unreadable' ? 'unreadable' : isDreamsScope(entry.checkupDuty) ? entry.dreamsCoverage ?? 'unknown' : undefined
  if (coverage === undefined) return undefined
  const at = entry.dreamsCheckedAt
  const text = at === undefined && coverage === 'ok' ? t('checkup.status.dreams.okUndated')
    : at === undefined && coverage === 'stale' ? t('checkup.status.dreams.staleUndated')
      : t(DREAMS_STATUS_KEY[coverage], at === undefined ? undefined : { date: formatDay(at, now, t) })
  return (
    <span className="pm-result-dreams">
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
  // 这个范围的记忆梦境还原没做完：和整理主题同一句
  if (failure.busyReason === 'restore-unfinished') return t('dreams.restore.unfinishedBusy')
  return failure.code === 'llm-unavailable' ? t('checkup.result.llmUnavailable')
    : failure.code === 'selection-unreadable' ? t('checkup.result.selectionUnreadable')
      : failure.code === 'governance-disabled' ? t('settings.governanceOff')
        : t('checkup.result.failed', { detail: failure.detail ?? failure.code })
}

/** 一行结果：p，原话（宿主的 message）放进悬停提示。 */
function Line({ children, title, isSoft = false }: { children: ReactNode; title?: string | undefined; isSoft?: boolean }) {
  return <p className={isSoft ? 'pm-checkup-line pm-checkup-line--soft' : 'pm-checkup-line'} title={title}>{children}</p>
}

/**
 * 结果行（体检页概览卡标题下的小字行）。按进入这个范围（换范围、重开页面）时读的「看过」记录显示，同一范围里切视图不重读；
 * 记忆页在待处理页签里、体检页点开任一档时把这一行的结果记为看过（seen.ts 的 unseenResults），换范围再回来就收起。
 * 链接只写导航目标，待处理页签负责跳到第一条带「新」的条目。
 */
export function ResultRow({ scope, nav, runs, seen, checkups, now }: {
  scope: PageScope
  nav: NavStore
  runs: CheckupRuns
  seen: Seen
  checkups: CheckupView | undefined
  now: number
}) {
  const t = useT()
  // 「正在体检」换成结果、结果收起时高度跟着过渡；挂载之后才出现的行淡入
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.setAttribute('data-live', '') }, [])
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
    if (failure !== undefined) lines.push(<Line key="manual-failed" title={failure.notRun === undefined && failure.busyReason === undefined && failure.code !== 'outcome-unknown' ? failure.detail : undefined}>{failureText(failure, t)}</Line>)
    if (scope.kind === 'all') {
      const all = checkups?.allResult ?? null
      if (all !== null && !isResultSeen(seen, all.checkupId, key)) {
        // 有范围这次没覆盖全：不说「没有发现新问题」；有范围没读全：写出来。
        // 这次各范围的结果按体检标识拼回：有可体检的范围最近一次结果已经不是这次的（之后又单独查过），这次的覆盖拼不全，也不说
        const subs = checkupResults(checkups).filter(({ scope: s, result }) => s !== SCOPE_KEYS.all && result.checkupId === all.checkupId)
        const isWhole = (checkups?.scopes ?? []).every(s => !s.isCheckable || s.lastResult?.checkupId === all.checkupId)
        const isPartial = !isWhole || subs.some(({ result }) => !isCoverageClear(result.coverage))
        const isReadIncomplete = subs.some(({ result }) => result.coverage?.isReadComplete === false)
        lines.push(...resultLines(all, 'all', isPartial, isReadIncomplete))
      }
      // 还没看过的自动体检结果：在那个范围、在「全部」看过的都不算
      const autos = unseenAutoResults(checkups, seen)
      const sum = (pick: (r: CheckupResult) => number) => autos.reduce((n, result) => n + pick(result), 0)
      const pendingN = sum(r => r.added.pending + (r.globalAdded?.pending ?? 0))
      const adviceN = sum(r => r.added.advice + (r.globalAdded?.advice ?? 0))
      if (pendingN + adviceN > 0) {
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
          ? <span className="pm-result-usage"><Sep />{t('checkup.result.usage', { n: formatNumber(result.usageTokens) })}</span>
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
  return <div ref={box} className="pm-result" aria-live="polite">{lines}</div>
}

export const resultLinesCss = `
.pm-result { display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-checkup-line { margin: 0; }
.pm-result[data-live] .pm-checkup-line { transition: opacity 200ms ease-out; }
@starting-style { .pm-result[data-live] .pm-checkup-line { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-result[data-live] .pm-checkup-line { transition: none; } }
.pm-checkup-line--soft { color: var(--pm-text-2); }
.pm-result .pm-link { font-size: 12px; }
.pm-result-usage { white-space: nowrap; }
/* 梦境检查状态前的琥珀圆点跟着文字走，长句照常折行 */
.pm-result-dreams .pm-marker { margin: -2px 6px 0 0; }
`
