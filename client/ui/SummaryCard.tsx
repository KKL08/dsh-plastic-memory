/**
 * 概览卡：体检页、梦境页最上面那块灰底圆角卡。左上一句 16/600 的结论，下面跟调用方的小字行（运行中、结果、失败等）；
 * 右上放手动按钮；下面一排状态格（小标题 + 一行值，格间细竖线），状态格下面可再跟一行小字。
 * 卡本身只放信息和调用方给的控件：各控件的悬停、焦点、不可用由控件自己画；读取中、读不到、空各写成一句结论由调用方给。
 * 主区（容器 pm-main）640 以下状态格上下排，格间换成横线；按钮放不下时折到结论下面。
 */
import { useId, type ReactNode } from 'react'

/** 状态格：小标题和一行值。 */
export interface SummaryStat { label: string; value: ReactNode }

/**
 * 「全部」概览卡的第一格「最近一次…」：atOf 给出时刻的各项里最晚的那项（同一时刻取先列的），值写 text；一项都没有写 none。
 * 体检页（最近一次检查）、梦境页（最近一次运行）共用。
 */
export function latestStat<T>(label: string, entries: readonly T[], atOf: (entry: T) => number | undefined, text: (entry: T, at: number) => string, none: string): SummaryStat {
  let latest: { entry: T; at: number } | undefined
  for (const entry of entries) {
    const at = atOf(entry)
    if (at !== undefined && (latest === undefined || at > latest.at)) latest = { entry, at }
  }
  return { label, value: latest === undefined ? none : text(latest.entry, latest.at) }
}

export function SummaryCard({ title, lines, actions, stats = [], foot }: {
  title: ReactNode
  /** 结论下面的小字行（调用方自己包，结果行要 aria-live 的在里面带）。 */
  lines?: ReactNode
  /** 右上的按钮。 */
  actions?: ReactNode
  stats?: readonly SummaryStat[]
  /** 状态格下面的一行小字。 */
  foot?: ReactNode
}) {
  const titleId = useId()
  return (
    <section className="pm-summary" aria-labelledby={titleId}>
      <div className="pm-summary-head">
        <div className="pm-summary-main">
          <h3 id={titleId} className="pm-summary-title">{title}</h3>
          {lines}
        </div>
        {actions !== undefined && actions !== null ? <div className="pm-summary-actions">{actions}</div> : null}
      </div>
      {stats.length > 0
        ? (
          <dl className="pm-summary-stats">
            {stats.map(({ label, value }) => (
              <div key={label} className="pm-summary-stat">
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )
        : null}
      {foot !== undefined && foot !== null ? <div className="pm-summary-foot">{foot}</div> : null}
    </section>
  )
}

export const summaryCardCss = `
.pm-summary { display: flex; flex-direction: column; border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg-block); }
.pm-summary-head { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; padding: 14px 16px; }
.pm-summary-main { flex: 1 1 260px; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.pm-summary-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-summary-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px; margin-left: auto; }
.pm-summary-stats { display: flex; margin: 0; padding: 12px 16px 14px; border-top: .5px solid var(--pm-line); }
.pm-summary-stat { flex: 1 1 0; min-width: 0; }
.pm-summary-stat + .pm-summary-stat { padding-left: 16px; box-shadow: inset .5px 0 0 var(--pm-line); }
.pm-summary-stat dt { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-summary-stat dd { margin: 2px 0 0; font-size: 14px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
/* 体检页、梦境页的页身：概览卡和下面几块一列排开 */
.pm-subpage { display: flex; flex-direction: column; gap: 20px; }
.pm-summary-sub, .pm-summary-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-summary-foot { display: flex; flex-direction: column; gap: 2px; margin-top: -6px; padding: 0 16px 14px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
@container pm-main (max-width: 640px) {
  .pm-summary-stats { flex-direction: column; gap: 8px; }
  .pm-summary-stat + .pm-summary-stat { padding: 8px 0 0; box-shadow: none; border-top: .5px solid var(--pm-line); }
}
`
