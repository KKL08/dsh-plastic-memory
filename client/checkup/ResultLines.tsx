/**
 * 体检页概览卡标题下的小字行怎么画（写什么见 summary.tsx）：几行各占一段，换内容时高度跟着过渡、新出现的行淡入；
 * 用 · 连起来的几段，和梦境检查状态那一句。
 */
import { useEffect, useRef, type ReactNode } from 'react'
import type { DreamsCoverage } from '../../src/gui/contract.ts'
import { formatDay, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { useHeightTransition } from '../ui/motion.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { DREAMS_ALERT_STATES, isDreamsScope } from './dreams-duty.ts'
import type { ScopeEntry } from './latest.ts'

/** 一行小字：key 认「还是不是同一行」；title 是悬停提示（宿主的原话）。 */
export interface SummaryLine { key: string; body: ReactNode; title?: string | undefined }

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
 * 单个范围里梦境的检查状态：梦境范围按取值写一句（缺取值按看不出来），要你知道的三种带琥珀圆点；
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

/** 概览卡标题下的几行小字。 */
export function SummaryLines({ lines }: { lines: readonly SummaryLine[] }) {
  // 「正在体检」换成结果、说明多了少了时高度跟着过渡；挂载之后才出现的行淡入
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.setAttribute('data-live', '') }, [])
  useHeightTransition(box, lines.map(line => line.key).join('|'))
  return <div ref={box} className="pm-result">{lines.map(({ key, body, title }) => <p key={key} className="pm-checkup-line" title={title}>{body}</p>)}</div>
}

export const resultLinesCss = `
.pm-result { display: flex; flex-direction: column; gap: 4px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-checkup-line { margin: 0; }
.pm-result[data-live] .pm-checkup-line { transition: opacity 200ms ease-out; }
@starting-style { .pm-result[data-live] .pm-checkup-line { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-result[data-live] .pm-checkup-line { transition: none; } }
.pm-result .pm-link { font-size: 12px; }
.pm-result-usage { white-space: nowrap; }
/* 梦境检查状态前的琥珀圆点跟着文字走，长句照常折行 */
.pm-result-dreams .pm-marker { margin: -2px 6px 0 0; }
`
