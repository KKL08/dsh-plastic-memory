/**
 * 概览卡：体检页、梦境页最上面那块灰底圆角卡。左上一行 14/600 的标题，说最近一次运行怎么样；下面跟调用方的小字行；右上放手动按钮。
 * 卡本身只放信息和调用方给的控件：各控件的悬停、焦点、不可用由控件自己画；读取中、读不到、空各写成一句标题由调用方给。
 * 主区窄了按钮放不下时折到标题下面。
 */
import { useId, type ReactNode } from 'react'

export function SummaryCard({ title, lines, actions, isLive = false }: {
  title: ReactNode
  /** 标题下面的小字行（调用方自己包）。 */
  lines?: ReactNode
  /** 右上的按钮。 */
  actions?: ReactNode
  /** 标题和小字会随运行变：读屏在变的时候念出来。 */
  isLive?: boolean
}) {
  const titleId = useId()
  return (
    <section className="pm-summary" aria-labelledby={titleId}>
      <div className="pm-summary-main" {...(isLive ? { 'aria-live': 'polite' as const } : {})}>
        <h3 id={titleId} className="pm-summary-title">{title}</h3>
        {lines}
      </div>
      {actions !== undefined && actions !== null ? <div className="pm-summary-actions">{actions}</div> : null}
    </section>
  )
}

export const summaryCardCss = `
.pm-summary {
  display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; padding: 14px 16px;
  border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg-block);
}
.pm-summary-main { flex: 1 1 260px; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.pm-summary-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-summary-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px; margin-left: auto; }
.pm-summary-sub { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/* 体检页、梦境页的页身：概览卡和下面几块一列排开 */
.pm-subpage { display: flex; flex-direction: column; gap: 20px; }
`
