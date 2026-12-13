/**
 * 分档行：整行一个展开按钮，内容在左，右端一个箭头，展开时箭头转 90°（对齐宿主 120ms ease，减少动态效果时不转动画）。
 * 体检页、梦境页「需要你决策的事」的分档行、健康分明细、梦境运行记录的每一次都用它。
 * - row：模块灰块里的一整行（最低 48px，悬停换底色，键盘焦点框画在行内，不被灰块的圆角裁掉）。
 * - inline：列表里一行标题（没有内边距和悬停底色，运行记录用）。
 * 不能展开时（不给 onToggle）画成同样排版的一行文字：没有箭头、悬停不变、不是按钮。
 * 展开的内容由调用方画在行后面；controls 是那块内容的 id，只在展开时带上。
 */
import type { ReactNode } from 'react'
import { Icon } from './Icon.tsx'

export function DisclosureRow({ isOpen = false, onToggle, controls, id, variant = 'row', className, children }: {
  isOpen?: boolean
  onToggle?: (() => void) | undefined
  /** 展开内容的 id。 */
  controls?: string | undefined
  id?: string | undefined
  variant?: 'row' | 'inline'
  /** 调用方自己的排版类（各处的字号、间距）。 */
  className?: string | undefined
  children: ReactNode
}) {
  const classes = ['pm-disclosure', `pm-disclosure--${variant}`, ...(className === undefined ? [] : [className])].join(' ')
  if (onToggle === undefined) return <div id={id} className={classes}>{children}</div>
  return (
    <button type="button" id={id} className={`${classes} pm-disclosure--toggle`} aria-expanded={isOpen} aria-controls={isOpen ? controls : undefined} onClick={onToggle}>
      {children}
      <Icon name="chevronRight" size={14} className="pm-disclosure-chevron" />
    </button>
  )
}

export const disclosureRowCss = `
.pm-disclosure {
  display: flex; align-items: center; gap: 8px; width: 100%;
  border: 0; background: none; font: inherit; color: var(--pm-text); text-align: left;
}
.pm-disclosure--row { min-height: 48px; padding: 8px 12px 8px 16px; border-radius: var(--dsw-radius-lg, 16px); }
.pm-disclosure--inline { padding: 4px 0; }
.pm-disclosure--toggle { cursor: pointer; }
.pm-disclosure--row.pm-disclosure--toggle:hover { background: var(--pm-hover); }
.pm-root .pm-disclosure--row.pm-disclosure--toggle:focus-visible { outline-offset: -2px; }
.pm-disclosure--inline.pm-disclosure--toggle:focus-visible { border-radius: 4px; }
.pm-disclosure-chevron { flex-shrink: 0; margin-left: auto; color: var(--pm-text-2); transition: transform 120ms ease; }
.pm-disclosure--toggle[aria-expanded='true'] .pm-disclosure-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .pm-disclosure-chevron { transition: none; } }
`
