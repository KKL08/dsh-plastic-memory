/**
 * 体检页概览卡写什么：一行标题说最近一次体检做完没有，下面几行小字说查了多少、新增几件、用了多少 token、差多少没查。
 * 单个范围用 scopeSummary，总览用 allSummary，都从上往下取第一个符合的情形。几件要决策由「需要你决策的事」说，这里不写。
 * 新增只在没看过时写（seen.ts），其余小字说的是最近这次体检的状态，看过以后也留着。
 */
import type { ReactNode } from 'react'
import { checkupKey, uncheckedCount, type CheckupResult, type CheckupView, type Scope } from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { serverReason } from '../command/reason.ts'
import { formatDay, formatDayTime, formatNumber, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type NewItemJump, type PageScope } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { autoCheckupTitle, effectiveFrequency } from './AutoCheckup.tsx'
import { causeText } from './cause.ts'
import { isDreamsScope, isDreamsUnreadable } from './dreams-duty.ts'
import { frequencyText } from './frequency.ts'
import { canSayClear, hasNoCheckup, hasRecord, isPartial, latestCheckup, type LatestCheckup, type ScopeEntry, type ScopeHealth } from './latest.ts'
import { dreamsStatus, joined, type SummaryLine } from './ResultLines.tsx'
import { busyHolder, type CheckupRuns, type RunFailure } from './runs.ts'
import { isResultSeen, unseenAutoResults, type Seen } from './seen.ts'

/** 概览卡写什么：一行标题，标题下几行小字。 */
export interface Summary { title: string; lines: readonly SummaryLine[] }

/** 两种概览卡都要的：体检视图、看过记录、进行中和手动没做成、待处理读没读全。 */
interface SummaryInput {
  checkups: CheckupView
  runs: CheckupRuns
  seen: Seen
  nav: NavStore
  /** 宿主能不能打开设置页：不能就不出「改 token 上限」的链接。 */
  canOpenSettings: boolean
  isPendingIncomplete: boolean
  now: number
  t: Translate
}

/** 项目还没有记忆时只写一句，手动体检没做成就写原因；其余情形见 scopeSummary。 */
export function emptySummary(scope: PageScope, runs: CheckupRuns, t: Translate): Summary {
  const failed = manualFailure(runs.failure(scope), t)
  return { title: t('checkup.run.empty.workspace'), lines: [...failed?.lines ?? [], ...outcomeUnknown(runs, scope, t)] }
}

/** 单个范围（全局记忆、一个项目）的概览卡；健康和体检两份视图里都有这个范围才能写。 */
export function scopeSummary(input: SummaryInput & { scope: Scope; entry: ScopeEntry; layer: ScopeHealth }): Summary {
  const { scope, entry, runs, now, t } = input
  const { title, lines } = scopeCase(input)
  return {
    title,
    lines: [
      ...lines,
      ...outcomeUnknown(runs, scope, t),
      // 开了梦境的范围由各情形自己写梦境的检查状态；读不到设置时职责看不出，不论哪种情形都接上这一句
      ...(entry.dreamsCoverage === 'unreadable' && !isDreamsScope(entry.checkupDuty) ? [{ key: 'dreams', body: dreamsStatus(entry, now, t) }] : []),
    ],
  }
}

function scopeCase(input: SummaryInput & { scope: Scope; entry: ScopeEntry; layer: ScopeHealth }): Summary {
  const { scope, entry, layer, checkups, runs, seen, now, t } = input
  const running = runningSummary(runs, runs.busyScope(scope), checkups, t) ?? manualFailure(runs.failure(scope), t)
  if (running !== undefined) return running

  const latest = latestCheckup(entry, layer)
  const isUnseen = latest.result !== undefined && !isResultSeen(seen, latest.result.checkupId, checkupKey(scope))
  const isDreams = isDreamsScope(entry.checkupDuty)
  // 仅手动的范围不会自动重试，职责看不出（缺字段、梦境设置读不到）时不说自动体检的事
  const isAuto = isAutoScope(entry)
  const autoFailed = isAuto && entry.failure !== null ? failedLine(entry.failure, now, t) : undefined
  const autoPaused = isAuto && entry.modelUnavailable !== null ? pausedLine(entry.modelUnavailable, t) : undefined
  const finished = (): Summary => ({
    title: t(latest.result?.by === 'auto'
      ? isPartial(latest) ? 'checkup.card.autoPartial' : 'checkup.card.autoDone'
      : isPartial(latest) ? 'checkup.card.partial' : 'checkup.card.done'),
    lines: finishedLines(input, latest, isUnseen),
  })

  if (latest.result?.by === 'manual' && isUnseen) {
    const { title, lines } = finished()
    return {
      title,
      lines: [
        ...lines,
        ...(autoPaused !== undefined ? [{ ...autoPaused, body: t('checkup.card.autoPaused.line', { text: autoPaused.body }) }]
          : autoFailed !== undefined ? [{ ...autoFailed, body: t('checkup.card.autoFailed.line', { text: autoFailed.body }) }] : []),
        ...(isDreams ? [{ key: 'dreams', body: dreamsStatus(entry, now, t) }] : []),
      ],
    }
  }
  if (isDreams) {
    return { title: t('checkup.card.dreams'), lines: [{ key: 'dreams', body: joined([dreamsStatus(entry, now, t), dreamsOffText(checkups, entry, t)]) }] }
  }
  // 两样都在时，模型用不了是更近的一次：记失败会清掉它，记它时留着旧的失败，那个重试时间已经过去
  if (autoPaused !== undefined) return { title: t('checkup.card.autoPaused'), lines: [autoPaused] }
  if (autoFailed !== undefined) return { title: t('checkup.card.autoFailed'), lines: [autoFailed, ...autoFailedRest(input, isUnseen)] }
  if (hasNoCheckup(entry)) return { title: t('checkup.page.title.never'), lines: [] }
  return finished()
}

/** 总览的概览卡：只看有记忆的范围。 */
export function allSummary(input: SummaryInput & { /** 「全部」体检实际会查的项目数。 */ projectCount: number }): Summary {
  const { checkups, runs, isPendingIncomplete, projectCount, t } = input
  const { title, lines } = allCase(input)
  // 只有一处在忙时标题照旧，另起一行写是哪一处：按钮这时也点不了，要说得出原因
  const busy = runs.busyScope({ kind: 'all' })
  const busyOne = busy === undefined || busy.kind === 'all' ? undefined : runningSummary(runs, busy, checkups, t)
  return {
    title,
    lines: [
      ...(busyOne !== undefined ? [{ key: 'busy', body: busyOne.title }] : []),
      ...lines,
      ...outcomeUnknown(runs, { kind: 'all' }, t),
      eachLine(projectCount, t),
      ...(isDreamsUnreadable(checkups) ? [{ key: 'dreams', body: t('checkup.status.dreams.unreadable') }] : []),
      ...(isPendingIncomplete ? [{ key: 'pending', body: t('checkup.status.incomplete') }] : []),
    ],
  }
}

/** 总览里那一句：立即体检会查哪些。视图还没读到时标题下也只有它。 */
export function eachLine(projectCount: number, t: Translate): SummaryLine {
  return { key: 'each', body: projectCount === 0 ? t('checkup.page.sub.all.none') : t(projectCount === 1 ? 'checkup.page.sub.all.one' : 'checkup.page.sub.all', { n: formatNumber(projectCount) }) }
}

function allCase(input: SummaryInput): Summary {
  const { checkups, runs, seen, now, t } = input
  const all: PageScope = { kind: 'all' }
  const busy = runs.busyScope(all)
  const running = (busy?.kind === 'all' ? runningSummary(runs, busy, checkups, t) : undefined) ?? manualFailure(runs.failure(all), t)
  if (running !== undefined) return running

  const scopes = checkups.scopes.filter(s => s.isCheckable)
  const autoScopes = scopes.filter(isAutoScope)
  const autos = unseenAutoResults(checkups, seen)
  const sum = (level: 'pending' | 'advice') => autos.reduce((n, r) => n + r.added[level] + (r.globalAdded?.[level] ?? 0), 0)
  const added = { pending: sum('pending'), advice: sum('advice') }

  /** 「全部」体检的结果；看过以后不再写新增，其余照写。 */
  const wholeSummary = (result: CheckupResult, isUnseen: boolean): Summary => {
    // 这次各范围的结果按体检标识拼回：之后又单独查过的范围，这次查没查全拼不回来，不算没查全，也不说「没有发现新问题」
    const parts = scopes.flatMap(s => (s.lastResult?.checkupId === result.checkupId ? [s.lastResult] : []))
    const partial = parts.filter(r => isPartial({ result: r, coverage: r.coverage }))
    const isClear = parts.length === scopes.length && parts.every(r => canSayClear({ result: r, coverage: r.coverage }))
    return {
      title: t(partial.length > 0 ? 'checkup.card.all.partial' : 'checkup.card.all.done'),
      lines: [
        ...firstLine([...(isUnseen ? addedLinks(result, input, isClear) : []), ...usage(result.usageTokens, t)]),
        ...(partial.length > 0 ? [{ key: 'unchecked', body: t(partial.length === 1 ? 'checkup.card.all.unchecked.one' : 'checkup.card.all.unchecked', { n: formatNumber(partial.length) }) }] : []),
        ...noteLines(result, partial.some(r => r.coverage?.isReadComplete === false), t),
        ...autoAddedLine(added, input),
      ],
    }
  }
  const whole = checkups.allResult
  if (whole !== null && !isResultSeen(seen, whole.checkupId, checkupKey(all))) return wholeSummary(whole, true)

  /** 自动体检的几种情形共用：没看过的新增合计，各自动范围最近一次自动体检的用量之和。 */
  const autoSummary = (title: string): Summary => {
    const tokens = autoScopes.flatMap(s => (s.lastResult?.by === 'auto' && s.lastResult.usageTokens !== undefined ? [s.lastResult.usageTokens] : []))
    return {
      title,
      lines: firstLine([
        ...levelLinks(added, input),
        ...(tokens.length > 0 ? [t('checkup.card.usageAll', { n: formatNumber(tokens.reduce((n, x) => n + x, 0)) })] : []),
      ]),
    }
  }
  /** 一处写哪一处，几处写个数。 */
  const named = (list: readonly ScopeEntry[], one: LocaleKey, many: LocaleKey) =>
    list.length === 1 ? t(one, { title: autoCheckupTitle(list[0]!.scope, t) }) : t(many, { n: formatNumber(list.length) })

  const stopped = autoScopes.filter(s => s.failure !== null || s.modelUnavailable !== null)
  if (stopped.length > 0) return autoSummary(named(stopped, 'checkup.card.all.autoFailed.one', 'checkup.card.all.autoFailed'))
  if (scopes.every(hasNoCheckup)) return { title: t('checkup.page.title.never'), lines: [] }
  const latestAuto = autoScopes.map(entry => ({ entry, ...latestCheckup(entry) })).filter(({ result: r }) => r?.by === 'auto')
  const partial = latestAuto.filter(isPartial).map(({ entry }) => entry)
  if (partial.length > 0) return autoSummary(named(partial, 'checkup.card.all.autoPartial.one', 'checkup.card.all.autoPartial'))
  if (autoScopes.length > 0 && latestAuto.length === autoScopes.length) return autoSummary(t('checkup.card.all.autoDone'))
  const waiting = autoScopes.filter(hasNoCheckup)
  if (waiting.length > 0) return autoSummary(t(waiting.length === 1 ? 'checkup.card.all.waiting.one' : 'checkup.card.all.waiting', { n: formatNumber(waiting.length) }))

  // 哪一处最近查过：体检和梦境里的体检都算；没查成的手动体检只写了结果，也算那时查过
  const last = scopes.filter(s => !hasNoCheckup(s)).map((entry): { entry: ScopeEntry; at: number; result?: CheckupResult | undefined } => {
    const { result: r } = latestCheckup(entry)
    const at = r?.completedAt ?? entry.lastCheckupAt ?? -Infinity
    const dreamsAt = entry.dreamsCheckedAt ?? -Infinity
    return dreamsAt > at ? { entry, at: dreamsAt } : { entry, at, result: r }
  }).reduce((best, x) => (x.at > best.at ? x : best))
  // 最近一次就是「全部」体检：各范围是同一次做完的，不挑一个范围写
  if (whole !== null && last.result?.checkupId === whole.checkupId) return wholeSummary(whole, false)
  return {
    title: t('checkup.card.all.latest', { date: formatDay(last.at, now, t), name: scopeLabel(last.entry.scope, t) }),
    lines: [...firstLine(usage(last.result?.usageTokens, t)), ...autoAddedLine(added, input)],
  }
}

/** 会自动体检的范围：频率不是仅手动，职责是普通体检（开了梦境的、梦境设置读不到的都不算）。 */
const isAutoScope = (entry: ScopeEntry) => entry.frequency !== 'manual' && entry.checkupDuty === 'full'

/** 正在跑：整理索引、处理还原、梦境占着都照实写，它们的结果不写在这张卡上，不说「做完在这里写结果」。 */
function runningSummary(runs: CheckupRuns, busy: PageScope | undefined, checkups: CheckupView, t: Translate): Summary | undefined {
  if (busy === undefined) return undefined
  const holder = busyHolder(runs, checkups, busy)
  const kind = busy.kind === 'workspace' ? 'workspace' : 'global'
  const name = busy.kind === 'workspace' ? { name: projectLabel(busy.workspacePath, t) } : undefined
  return {
    title: holder === 'organize' ? t(`checkup.card.organizing.${kind}`, name)
      : holder === 'restore' ? t(`checkup.card.restoring.${kind}`, name)
        : holder === 'dreams' ? t('dreams.status.runningBar')
          : t(`checkup.card.running.${busy.kind}`, name),
    lines: [{ key: 'running', body: t(holder === 'checkup' ? 'checkup.card.running.hint' : 'checkup.card.busy.hint') }],
  }
}

/** 本窗口的手动体检没做成；连接断了、结果不明的不占标题（见 outcomeUnknown）。原话放悬停，界面自己写了原因的几种不放。 */
function manualFailure(failure: RunFailure | undefined, t: Translate): Summary | undefined {
  if (failure === undefined || failure.code === 'outcome-unknown') return undefined
  const known = failure.notRun !== undefined ? t(NOT_RUN_KEYS[failure.notRun])
    // 这个范围的记忆梦境还原没做完：和整理主题同一句
    : failure.busyReason === 'restore-unfinished' ? t('dreams.restore.unfinishedBusy') : undefined
  const reason = known ?? (failure.code === 'llm-unavailable' ? t('checkup.card.reason.llmUnavailable')
    : failure.code === 'selection-unreadable' ? t('checkup.card.reason.selectionUnreadable')
      : failure.code === 'governance-disabled' ? t('settings.governanceOff') : undefined)
  return {
    title: t(reason === undefined ? 'checkup.card.failed' : 'checkup.card.notRun'),
    lines: [{ key: 'manual-failed', body: reason ?? serverReason(failure.code, failure.detail, t).text, title: known === undefined ? failure.detail : undefined }],
  }
}

/** 连接断了、结果不明：体检可能已经做完，另起一行写中性说法。 */
function outcomeUnknown(runs: CheckupRuns, scope: PageScope, t: Translate): SummaryLine[] {
  return runs.failure(scope)?.code === 'outcome-unknown' ? [{ key: 'outcome-unknown', body: t('command.outcomeUnknown') }] : []
}

function failedLine({ cause, retryAt, isRetryLimitReached }: NonNullable<ScopeEntry['failure']>, now: number, t: Translate): SummaryLine & { body: string } {
  return {
    key: 'auto-failed', title: cause.message,
    body: t(isRetryLimitReached ? 'checkup.card.autoFailed.next' : 'checkup.card.autoFailed.retry', { cause: causeText(cause, t), time: formatDayTime(retryAt, now, t) }),
  }
}

/** 用不了的是体检选的模型时照实说，不说成默认模型。 */
function pausedLine(cause: NonNullable<ScopeEntry['modelUnavailable']>, t: Translate): SummaryLine & { body: string } {
  return { key: 'model', title: cause.message, body: t(cause.isSelectedModel === true ? 'checkup.card.model.selected' : 'checkup.card.model.default', { cause: causeText(cause, t) }) }
}

/**
 * 自动体检没做完时原因下面的几行，只在这次真的跑过、写了结果时有。原因是体检出错时多半没跑起来，最近一次结果是更早那次的，
 * 只有那次有记忆没读出来才写，它就是没做完的原因。
 */
function autoFailedRest(input: SummaryInput & { scope: Scope; entry: ScopeEntry }, isUnseen: boolean): SummaryLine[] {
  const { scope, entry, t } = input
  const result = entry.lastResult
  if (result?.by !== 'auto') return []
  const { coverage } = result
  const isReadIncomplete = coverage?.isReadComplete === false
  if (entry.failure?.cause.kind === 'error') return isReadIncomplete ? noteLines({ notes: [] }, true, t) : []
  const unchecked = coverage === undefined ? 0 : uncheckedCount(coverage)
  return [
    ...(unchecked > 0 ? [{ key: 'rule-only', body: uncheckedText('ruleOnly', scope, unchecked, t) }] : []),
    ...firstLine([...(isUnseen ? addedLinks(result, input, canSayClear({ result, coverage })) : []), ...usage(result.usageTokens, t)]),
    // 标题已经说了没做完，不再写「内容检查没有完成」
    ...noteLines({ ...result, notes: result.notes.filter(n => n.code !== 'semantic-failed') }, isReadIncomplete, t),
  ]
}

/** 做完之后的小字：查了几条或还差几条 · 新增 · 用量 · 之后的改动，下面是说明、没比完的组合、待处理读不全，各占一行。 */
function finishedLines(input: SummaryInput & { scope: Scope; entry: ScopeEntry; layer: ScopeHealth }, latest: LatestCheckup, isUnseen: boolean): SummaryLine[] {
  const { scope, entry, layer, nav, canOpenSettings, isPendingIncomplete, t } = input
  const { result, coverage } = latest
  const total = layer.totalMemories - (layer.createdSinceCheckup ?? 0)
  const unchecked = coverage === undefined ? 0 : uncheckedCount(coverage)
  const changed = isDreamsScope(entry.checkupDuty) || (result !== undefined && !hasRecord(result)) ? 0 : layer.changedSinceCheckup ?? 0
  const pairs = coverage?.pairs?.pending ?? 0
  return [
    ...firstLine([
      ...(!isPartial(latest) ? [t(total === 1 ? 'checkup.card.checked.one' : 'checkup.card.checked', { n: formatNumber(total) })]
        : unchecked > 0 ? [uncheckedText('unchecked', scope, unchecked, t)] : []),
      ...(result !== undefined && isUnseen ? addedLinks(result, input, canSayClear(latest)) : []),
      ...usage(result?.usageTokens, t),
      ...(changed > 0 ? [t('checkup.card.changed', { n: formatNumber(changed) })] : []),
    ]),
    ...noteLines(result ?? { notes: [] }, coverage?.isReadComplete === false, t),
    ...(pairs > 0
      ? [{
          key: 'pairs',
          body: (
            <>
              {t(pairs === 1 ? 'checkup.card.pairs.one' : 'checkup.card.pairs', { n: formatNumber(pairs) })}
              {canOpenSettings ? <>{' '}{link(t('checkup.status.pairs.settings'), () => { nav.openSettings('checkupTokenCap') })}</> : null}
            </>
          ),
        }]
      : []),
    ...(isPendingIncomplete ? [{ key: 'pending', body: t('checkup.status.incomplete') }] : []),
  ]
}

/** 还有几条没查内容，按范围和单复数（英文）选句子：项目的条数含全局记忆，照实写明。 */
const UNCHECKED_KEYS = {
  unchecked: {
    global: { one: 'checkup.card.unchecked.one', many: 'checkup.card.unchecked' },
    workspace: { one: 'checkup.card.unchecked.workspace.one', many: 'checkup.card.unchecked.workspace' },
  },
  ruleOnly: {
    global: { one: 'checkup.card.ruleOnly.one', many: 'checkup.card.ruleOnly' },
    workspace: { one: 'checkup.card.ruleOnly.workspace.one', many: 'checkup.card.ruleOnly.workspace' },
  },
} as const

function uncheckedText(sentence: keyof typeof UNCHECKED_KEYS, scope: Scope, n: number, t: Translate): string {
  return t(UNCHECKED_KEYS[sentence][scope.kind][n === 1 ? 'one' : 'many'], { n: formatNumber(n) })
}

/** 关掉梦境以后这个范围怎么查。 */
function dreamsOffText(checkups: CheckupView, entry: ScopeEntry, t: Translate): string {
  const { frequency, isOwn } = effectiveFrequency(checkups, entry.scope)
  return frequency === 'manual' ? t('checkup.card.dreams.off.manual')
    : isOwn ? t('checkup.card.dreams.off.own', { value: frequencyText(frequency, t) }) : t('checkup.card.dreams.off.follow')
}

const link = (text: string, onClick: () => void) => <button type="button" className="pm-link" onClick={onClick}>{text}</button>
/** 几段连成一行；一段都没有就没有这一行。 */
const firstLine = (parts: readonly ReactNode[]): SummaryLine[] => (parts.length === 0 ? [] : [{ key: 'head', body: joined(parts) }])
// 用量不拆行：放不下时整段折到下一行
const usage = (tokens: number | undefined, t: Translate): ReactNode[] =>
  tokens === undefined ? [] : [<span className="pm-result-usage">{t('checkup.result.usage', { n: formatNumber(tokens) })}</span>]

/** 跳到待处理里第一条带「新」的；target 是要换去的范围。 */
function jump(nav: NavStore, to: NewItemJump, target?: Scope): void {
  nav.update({ view: 'todo', newItem: to, memoryId: undefined, ...(target !== undefined ? { scope: target } : {}) })
}

function levelLinks(added: { pending: number; advice: number }, { nav, t }: SummaryInput): ReactNode[] {
  return [
    ...(added.pending > 0 ? [link(t('checkup.result.newTodo', { n: formatNumber(added.pending) }), () => { jump(nav, 'todo') })] : []),
    ...(added.advice > 0 ? [link(t('checkup.result.newAdvice', { n: formatNumber(added.advice) }), () => { jump(nav, 'advice') })] : []),
  ]
}

/** 一次结果的新增（链接）；一件都没有时写没有发现新问题，没覆盖全（isClear 为假）只说查过的部分。 */
function addedLinks(result: CheckupResult, input: SummaryInput, isClear: boolean): ReactNode[] {
  const { nav, t } = input
  const globalN = (result.globalAdded?.pending ?? 0) + (result.globalAdded?.advice ?? 0)
  const links = [
    ...levelLinks(result.added, input),
    ...(globalN > 0 ? [link(t('checkup.result.newGlobal', { n: formatNumber(globalN) }), () => { jump(nav, 'any', { kind: 'global' }) })] : []),
  ]
  // 模型用不了、只做了规则检查：说明那行已经写了内容检查没有做，不再说没有发现新问题
  if (links.length === 0 && result.notes.some(n => n.code === 'model-unavailable')) return []
  return links.length > 0 ? links : [t(isClear ? 'checkup.result.nothingNew' : 'checkup.result.nothingNew.partial')]
}

/** 标题说的是「全部」结果或最近一次体检时，没看过的自动体检新增另起一行，写明是自动体检的。 */
function autoAddedLine({ pending, advice }: { pending: number; advice: number }, { nav, t }: SummaryInput): SummaryLine[] {
  if (pending + advice === 0) return []
  return [{
    key: 'auto',
    body: joined([
      ...(pending > 0 ? [link(t('checkup.result.autoNewTodo', { n: formatNumber(pending) }), () => { jump(nav, 'todo') })] : []),
      ...(advice > 0 ? [link(t(pending > 0 ? 'checkup.result.autoNewAdvice' : 'checkup.result.autoNewAdviceOnly', { n: formatNumber(advice) }), () => { jump(nav, 'advice') })] : []),
    ]),
  }]
}

/**
 * 一次结果的说明，各占一行：有记忆没读出来、内容检查没做完、模型用不了、指令文件没读到或没读全、改用了默认模型。
 * 「全部」体检里同一说明可能来自几个范围（原因各不相同），同一说明码只写一行。分批检查没有要用户知道的后果，不写。
 */
function noteLines(result: Pick<CheckupResult, 'notes' | 'modelFallback'>, isReadIncomplete: boolean, t: Translate): SummaryLine[] {
  const notes = result.notes.filter((n, i) => result.notes.findIndex(m => m.code === n.code) === i).flatMap(({ code, cause }): SummaryLine[] => {
    const text = code === 'semantic-failed'
      ? cause === undefined ? t('checkup.result.note.semanticFailed.bare') : t('checkup.result.note.semanticFailed', { cause: causeText(cause, t) })
      : code === 'model-unavailable'
        ? cause === undefined ? t('checkup.result.note.modelUnavailable.bare') : t('checkup.result.note.modelUnavailable', { cause: causeText(cause, t) })
        // 指令文件读取失败（没有指令文件不算）、没读全时各说一句；读取失败的原因在悬停里
        : code === 'baseline-missing' ? t('checkup.result.note.baselineMissing')
          : code === 'baseline-truncated' ? t('checkup.result.note.baselineTruncated') : undefined
    return text === undefined ? [] : [{ key: code, body: text, title: cause?.message }]
  })
  return [
    ...(isReadIncomplete ? [{ key: 'read-incomplete', body: t('checkup.result.note.readIncomplete') }] : []),
    ...notes,
    ...(result.modelFallback !== undefined ? [{ key: 'model-fallback', body: t('checkup.result.note.modelFallback') }] : []),
  ]
}
