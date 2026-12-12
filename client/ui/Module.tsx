/**
 * 页面里的一块模块：14/600 的小标题（可带件数、一句小字），下面隔 8px 一块灰底圆角块，块下可再跟一句说明。
 * 体检页、梦境页的「需要你决策的事」「健康分明细」「体检设置」「梦境设置」「运行记录」都用它。
 * 只是外壳：块里的内容和它的各种样子（读取中、空、出错）由调用方画。
 */
import { useId, type ReactNode, type Ref } from 'react'

export function Module({ title, count, note, foot, headingRef, children }: {
  title: string
  /** 小标题后的件数（已格式化）。 */
  count?: string | undefined
  /** 小标题后的一句小字。 */
  note?: string | undefined
  /** 灰块下面的一句说明。 */
  foot?: ReactNode
  /** 给了时小标题能接焦点（从别处跳过来落在这一块）。 */
  headingRef?: Ref<HTMLHeadingElement>
  children: ReactNode
}) {
  const titleId = useId()
  return (
    <section className="pm-module" aria-labelledby={titleId}>
      <header className="pm-module-head">
        <h3 id={titleId} ref={headingRef} className="pm-module-title" tabIndex={headingRef === undefined ? undefined : -1}>{title}</h3>
        {count !== undefined ? <span className="pm-module-count">{count}</span> : null}
        {note !== undefined ? <span className="pm-module-note">{note}</span> : null}
      </header>
      <div className="pm-module-block">{children}</div>
      {foot !== undefined && foot !== null ? <div className="pm-module-foot">{foot}</div> : null}
    </section>
  )
}

export const moduleCss = `
.pm-module { display: flex; flex-direction: column; gap: 8px; }
.pm-module-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; }
.pm-module-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-module-title:focus { outline: none; }
.pm-module-title:focus-visible { border-radius: 4px; }
.pm-module-count { font-size: 13px; line-height: 1.5; color: var(--pm-text-2); font-variant-numeric: tabular-nums; }
.pm-module-note { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-module-block { border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg-block); }
.pm-module-foot { margin-top: -2px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
