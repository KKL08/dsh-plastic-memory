/**
 * 设置行：梦境设置的一行。左边名称（可带一句说明），右边一个下拉（菜单本体是 ScopeMenu）。说明跟在名称后面，放不下时折到下一行。
 * 整行是一个入口的（打开会话清单）用 SettingLink：整行能点，右边一个箭头。几行叠在同一块灰底里，行间一条细线。
 */
import type { ReactNode, Ref } from 'react'
import { Icon } from '../ui/Icon.tsx'
import { ScopeMenu, type ScopeMenuProps } from './ScopeMenu.tsx'

export function SettingRow({ label, description, menu, children }: {
  label: string
  /** 名称下面的一句说明。 */
  description?: string | undefined
  /** 右边的下拉。 */
  menu?: Omit<ScopeMenuProps, 'label' | 'isField'>
  /** 右边放别的控件（没有下拉时）。 */
  children?: ReactNode
}) {
  return (
    <div className="pm-pref-row">
      <div className="pm-pref-text">
        <span className="pm-pref-label">{label}</span>
        {description !== undefined ? <span className="pm-pref-description">{description}</span> : null}
      </div>
      {menu !== undefined ? <ScopeMenu {...menu} isField /> : children}
    </div>
  )
}

/** 整行是一个入口：名称在左、箭头在右，悬停整行变底色。 */
export function SettingLink({ label, onClick, buttonRef }: { label: string; onClick: () => void; buttonRef?: Ref<HTMLButtonElement> }) {
  return (
    <button ref={buttonRef} type="button" className="pm-pref-row pm-pref-link" onClick={onClick}>
      <span className="pm-pref-label">{label}</span>
      <Icon name="chevronRight" size={14} />
    </button>
  )
}

export const settingRowCss = `
.pm-pref-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; min-height: 48px; padding: 9px 12px 9px 16px; }
.pm-pref-row + .pm-pref-row { box-shadow: inset 0 .5px 0 var(--pm-line); }
.pm-pref-text { flex: 1 1 200px; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; }
.pm-pref-label { font-size: 14px; line-height: 1.5; color: var(--pm-text); }
.pm-pref-description { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pref-link {
  width: 100%; border: 0; background: transparent; font: inherit; text-align: left; cursor: pointer; color: var(--pm-text-2);
}
.pm-pref-link:last-child { border-radius: 0 0 var(--dsw-radius-lg, 16px) var(--dsw-radius-lg, 16px); }
.pm-pref-link:hover { background: var(--pm-hover); }
.pm-root .pm-pref-link:focus-visible { outline-offset: -2px; }
`
