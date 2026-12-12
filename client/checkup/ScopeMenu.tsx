/**
 * 按范围设一个值的菜单（自动体检、记忆梦境共用，DESIGN.md Auto Checkup Menu）：菜单外壳 ScopeMenu、能选的一项 MenuOption、
 * 「单独设置的」一节 OwnList，以及它们的样式。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type FocusEvent, type MouseEvent, type ReactNode } from 'react'
import { checkupKey, type Scope } from '../../src/gui/contract.ts'
import { useT } from '../i18n.tsx'
import { scopeLabel } from '../nav.ts'
import { Icon } from '../ui/Icon.tsx'

/** 菜单宽度与离视口左缘的最小距离：右对齐会伸出左缘时（窄窗口里控件折到第二行）改成左对齐。 */
const MENU_WIDTH = 272
export const EDGE = 8
/** 菜单和按钮之间的空隙，同样式里的 calc(100% + 4px)。 */
const MENU_GAP = 4

/** 菜单里能选的一项：勾、名称、说明。 */
export function MenuOption({ id, name, hint, isChecked, onChoose }: { id: string; name: string; hint: string; isChecked: boolean; onChoose: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={isChecked}
      aria-label={name}
      aria-describedby={id}
      tabIndex={-1}
      data-menu-item=""
      data-checked={isChecked}
      className="pm-auto-option"
      onClick={onChoose}
    >
      <Check isChecked={isChecked} />
      <span className="pm-auto-option-name">{name}</span>
      <span id={id} className="pm-auto-option-hint">{hint}</span>
    </button>
  )
}

/** 「全部」菜单里「单独设置的，不跟这里」一节：每行范围名加值、「改回跟随」。 */
export function OwnList({ title, rows, onUnfollow }: {
  title: string
  rows: ReadonlyArray<{ scope: Scope; label: string }>
  onUnfollow: (scope: Scope, event: MouseEvent<HTMLButtonElement>) => void
}) {
  const t = useT()
  const id = useId()
  return (
    <ul role="group" aria-labelledby={`${id}-own`} className="pm-auto-own">
      <li role="none" id={`${id}-own`} className="pm-auto-own-title">{title}</li>
      {rows.map(({ scope, label }) => (
        <li role="none" key={checkupKey(scope)} className="pm-auto-own-row">
          <span className="pm-auto-own-label">{label}</span>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            data-menu-item=""
            className="pm-link pm-auto-own-back"
            aria-label={t('checkup.auto.own.backAria', { name: scopeLabel(scope, t) })}
            onClick={(event) => { onUnfollow(scope, event) }}
          >
            {t('checkup.auto.own.back')}
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 菜单外壳的参数（设置行把它原样交给 ScopeMenu）。 */
export interface ScopeMenuProps {
  /** 按钮里值前面的名称；设置行里名称写在行首，不给。 */
  label?: string
  value: string
  aria: string
  title: string
  foot: string
  /** 上次保存没成功的提示（没存上，或结果不明的中性说法），按钮旁写一句。 */
  failedNote?: string | undefined
  /** 菜单靠按钮哪一边展开。 */
  align?: 'start' | 'end'
  /** 按钮画成设置行行尾的值框（白底细描边），不是透明按钮。 */
  isField?: boolean
  onOpen?: () => void
  onDismiss?: () => void
  onClose?: () => void
  children: (menu: { close: (focusTrigger: boolean) => void }) => ReactNode
}

/**
 * 按范围设一个值的菜单外壳（自动体检、记忆梦境共用，DESIGN.md Auto Checkup Menu）：按钮写当前值（可带名称），点开菜单；
 * 打开时焦点落在选中项，上下键在项间移动、回车空格当场选中、Esc 关并把焦点放回按钮，点菜单外或焦点离开时收起（先调 onDismiss）。
 * 缺省右对齐，会伸出视口左缘时改左对齐；align 给 start 时一律左对齐（按钮在所在区域左侧时用）。下方放不下、上方更宽时往上开。菜单内容由 children 画，拿到关菜单和列出菜单项的函数。
 */
export function ScopeMenu({ label, value, aria, title, foot, failedNote, align = 'end', isField = false, onOpen, onDismiss, onClose, children }: ScopeMenuProps) {
  const menuId = useId()
  const [isOpen, setOpen] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
  const [isUp, setUp] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  /** 菜单开着：收起之后迟到的失焦、点击不再生效（免得同一个草稿发两次）。 */
  const isOpenNow = useRef(false)

  const items = () => [...menu.current?.querySelectorAll<HTMLElement>('[data-menu-item]') ?? []]
  const close = (focusTrigger: boolean) => {
    isOpenNow.current = false
    setOpen(false)
    onClose?.()
    if (focusTrigger) trigger.current?.focus()
  }
  const dismiss = () => {
    if (!isOpenNow.current) return
    onDismiss?.()
    close(false)
  }

  // 打开时焦点落在选中项（每 N 天落在输入框）。菜单缺省往下开、最多到视口底边；下方放不下整张菜单、上方空间更大时
  // （设置块在页面最底下）改往上开、最多到视口顶边，不滚动页面。长了在菜单里滚动。
  useLayoutEffect(() => {
    if (!isOpen) return
    const box = menu.current
    const anchor = trigger.current
    if (box !== null && anchor !== null) {
      const below = window.innerHeight - box.getBoundingClientRect().top - EDGE
      const above = anchor.getBoundingClientRect().top - MENU_GAP - EDGE
      const isUp = box.scrollHeight > below && above > below
      setUp(isUp)
      box.style.maxHeight = `${Math.max(0, isUp ? above : below)}px`
    }
    const list = items()
    ;(list.find(el => el.dataset.checked === 'true') ?? list[0])?.focus()
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) dismiss() }
    document.addEventListener('pointerdown', onPointer, true)
    return () => { document.removeEventListener('pointerdown', onPointer, true) }
  })

  const toggle = () => {
    if (isOpen) { dismiss(); return }
    onOpen?.()
    setStartAligned(align === 'start' || (trigger.current?.getBoundingClientRect().right ?? Infinity) - MENU_WIDTH < EDGE)
    isOpenNow.current = true
    setOpen(true)
  }
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close(true)
      return
    }
    // 菜单项上的回车、空格：当场选中（不等按钮的原生激活，空格要到松开才触发）
    const active = event.target
    if ((event.key === 'Enter' || event.key === ' ') && active instanceof HTMLButtonElement && menu.current?.contains(active)) {
      event.preventDefault()
      active.click()
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const list = items()
    const at = list.indexOf(event.target as HTMLElement)
    // 焦点在菜单本身（点了菜单里的空白处）：下键到第一项，上键到最后一项
    const next = at === -1 ? (step === 1 ? 0 : list.length - 1) : (at + step + list.length) % list.length
    list[next]?.focus()
  }
  const onMenuBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next !== null && (menu.current?.contains(next) || next === trigger.current)) return
    dismiss()
  }

  return (
    <div ref={root} className="pm-auto">
      {failedNote !== undefined ? <p className="pm-auto-failed" role="status">{failedNote}</p> : null}
      <button
        ref={trigger}
        type="button"
        className={isField ? 'pm-auto-trigger pm-auto-trigger--field' : 'pm-auto-trigger'}
        aria-label={aria}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={toggle}
      >
        {label !== undefined ? <span>{label}</span> : null}
        <span className="pm-auto-value">{value}</span>
        <Icon name="chevronsUpDown" size={14} />
      </button>
      {isOpen
        ? (
          <div
            ref={menu}
            id={menuId}
            role="menu"
            aria-labelledby={`${menuId}-title`}
            tabIndex={-1}
            className={['pm-auto-menu', isStartAligned ? 'pm-auto-menu--start' : '', isUp ? 'pm-auto-menu--up' : ''].filter(Boolean).join(' ')}
            onKeyDown={onMenuKey}
            onBlur={onMenuBlur}
          >
            <p id={`${menuId}-title`} className="pm-auto-menu-title">{title}</p>
            {children({ close })}
            <p className="pm-auto-menu-foot">{foot}</p>
          </div>
        )
        : null}
    </div>
  )
}

/** 菜单项前的勾：选中时画勾，没选中留出同样宽度。 */
export function Check({ isChecked }: { isChecked: boolean }) {
  return (
    <span className="pm-auto-check" aria-hidden="true">
      {isChecked
        ? <Icon name="check" size={14} />
        : null}
    </span>
  )
}

export const scopeMenuCss = `
/* 菜单挂在触发按钮下方右对齐（--start 左对齐；--up 下方放不下时挂在按钮上方） */
.pm-auto-menu {
  position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; border-radius: 14px;
  background: var(--pm-bg-raised); box-shadow: var(--dsw-elevation-panel); outline: none; text-align: left;
}
.pm-auto-menu--start { right: auto; left: 0; }
.pm-auto-menu--up { top: auto; bottom: calc(100% + 4px); }
.pm-auto { position: relative; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
.pm-auto-failed { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-auto-trigger {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px 0 10px; border: 0; border-radius: var(--dsw-radius-md, 12px);
  background: transparent; font: inherit; font-size: 13px; line-height: 1.5; white-space: nowrap; color: var(--pm-text-2); cursor: pointer;
}
.pm-auto-trigger:hover, .pm-auto-trigger[aria-expanded='true'] { background: var(--pm-hover); }
.pm-auto-value { color: var(--pm-text); }
/* 设置行行尾的值框：白底细描边，按下、展开时同悬停 */
.pm-auto-trigger--field { height: 28px; gap: 4px; padding: 0 6px 0 10px; border: .5px solid var(--pm-line-input); background: var(--pm-bg); }
.pm-auto-trigger--field:hover, .pm-auto-trigger--field[aria-expanded='true'] { background: var(--pm-hover); }
.pm-auto-trigger--field[aria-disabled='true'] { opacity: .4; cursor: default; }
.pm-auto-trigger--field[aria-disabled='true']:hover { background: var(--pm-bg); }
/* 不能改的值框被键盘聚焦：整块恢复不透明，焦点框不跟着变淡，只把值和箭头调淡（同不可用按钮） */
.pm-auto-trigger--field[aria-disabled='true']:focus-visible { opacity: 1; }
.pm-auto-trigger--field[aria-disabled='true']:focus-visible > * { opacity: .4; }
.pm-auto-menu { width: 272px; padding: 6px; display: flex; flex-direction: column; }
/* 菜单长过可视区域时在菜单里滚动（max-height 由打开时按菜单位置量出） */
.pm-auto-menu[role='menu'] { overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; }
.pm-auto-menu-title { margin: 0; padding: 6px 8px 4px; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-auto-option {
  display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 8px; align-items: center;
  width: 100%; padding: 6px 8px; border: 0; border-radius: 10px; background: transparent;
  font: inherit; text-align: left; color: var(--pm-text); cursor: pointer;
}
.pm-auto-option:hover, .pm-auto-option:focus-within { background: var(--pm-hover); }
.pm-auto-check { grid-row: 1; display: inline-flex; color: var(--pm-text); }
.pm-auto-option-name { grid-column: 2; display: inline-flex; align-items: center; gap: 6px; font-size: 13px; line-height: 1.5; }
.pm-auto-option-hint { grid-column: 2; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-auto-own { margin: 4px 0 0; padding: 6px 0 0; list-style: none; border-top: .5px solid var(--pm-line); }
.pm-auto-own-title { padding: 2px 8px 4px; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-auto-own-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px; font-size: 13px; line-height: 1.5; }
.pm-auto-own-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-auto-own-back { flex-shrink: 0; font-size: 12px; }
.pm-auto-menu-foot { margin: 4px 0 0; padding: 8px 8px 4px; border-top: .5px solid var(--pm-line); font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
