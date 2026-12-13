/**
 * 概况条：一块灰底圆角条，并排几格，格间一条细竖线；每格一个 13px 小标题，下面一行 14px 内容。
 * 只放信息、不放控件，所以没有悬停、焦点、不可用几种样子；格里的内容由调用方按读取中、读不到、空各自写成一句。
 * 记忆页主区（容器 pm-main）640 以下改成上下排，格间换成横线。
 */
import type { ReactNode } from 'react'

/** 概况条的一格：小标题和一行内容。 */
export interface OverviewCell {
  title: string
  body: ReactNode
}

/** 概况条：label 是整块的无障碍名，cells 按顺序并排。 */
export function Overview({ label, cells }: { label: string; cells: readonly OverviewCell[] }) {
  return (
    <section className="pm-overview" aria-label={label}>
      {cells.map(({ title, body }) => (
        <div key={title} className="pm-overview-cell">
          <p className="pm-overview-title">{title}</p>
          <div className="pm-overview-body">{body}</div>
        </div>
      ))}
    </section>
  )
}

export const overviewCss = `
.pm-overview { display: flex; gap: 16px; padding: 12px 16px; border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg-block); }
/* 各格按内容宽度起算、余下的平分：内容短的一格不占走长的一格要的宽度 */
.pm-overview-cell { flex: 1 1 auto; min-width: 0; }
.pm-overview-cell + .pm-overview-cell { padding-left: 16px; box-shadow: inset .5px 0 0 var(--pm-line); }
.pm-overview-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 20px; color: var(--pm-text); }
.pm-overview-body { display: flex; align-items: center; flex-wrap: wrap; gap: 0 6px; margin-top: 4px; font-size: 14px; line-height: 1.5; color: var(--pm-text); }
.pm-overview-soft { color: var(--pm-text-2); }
/* 补充的一句另起一行 */
.pm-overview-sub { flex-basis: 100%; }
.pm-overview-tier { display: inline-flex; align-items: center; gap: 5px; margin-right: 12px; }
.pm-overview-tier b { font-weight: 600; font-variant-numeric: tabular-nums; }
@container pm-main (max-width: 640px) {
  .pm-overview { flex-direction: column; gap: 10px; }
  .pm-overview-cell + .pm-overview-cell { padding: 10px 0 0; box-shadow: none; border-top: .5px solid var(--pm-line); }
}
`
