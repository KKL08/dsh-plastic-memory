/**
 * 设置页用到的宿主控件对齐版（标记与 CSS 对齐宿主 0.2.1-rc.2 ui-primitives，技能禁止外部插件 require 它）：
 * 文本输入（settings-form/fields 的 .input / .invalid）、Dialog（Modal.tsx 的居中弹层）、开关（Switch）。
 * 步进（Stepper）宿主没有，借分段控件的轨道：两头各一个方按钮，中间是当前值。
 * 项名后的「i」（InfoPopover）对齐宿主设置页操作卡片那一行的信息按钮（ghost 小按钮 + 点击钉住的说明气泡）。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useGateway } from '../gateway.ts'
import type { Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { Icon } from '../ui/Icon.tsx'
import { SettingsHint, useSettingsHintId } from '../ui/Settings.tsx'

/** 文本输入；`error` 非空时描红并在下方就地写原因（替换说明）。 */
export function TextField({ id, value, onChange, error, hint, multiline = false, readOnly = false, disabled = false, inputMode, isSecret = false, label }: {
  id: string
  value: string
  onChange: (text: string) => void
  error?: string | undefined
  hint?: ReactNode
  multiline?: boolean
  readOnly?: boolean
  disabled?: boolean
  inputMode?: 'numeric'
  /** 密码框：输入不回显，浏览器不自动填、不记。 */
  isSecret?: boolean
  /** 没有对应 label 元素时的读屏名字。 */
  label?: string
}) {
  const messageId = `${id}-message`
  const described = [error !== undefined || hint !== undefined ? messageId : undefined, useSettingsHintId()].filter(Boolean).join(' ')
  const props = {
    id, value, readOnly, disabled,
    className: multiline ? 'pm-input pm-input--multiline' : 'pm-input',
    'aria-describedby': described === '' ? undefined : described,
    ...(label !== undefined ? { 'aria-label': label } : {}),
    ...(error !== undefined ? { 'aria-invalid': true } : {}),
  }
  return (
    <>
      {multiline
        ? <textarea rows={2} {...props} onChange={(event) => { onChange(event.target.value) }} />
        : <input type={isSecret ? 'password' : 'text'} inputMode={inputMode} {...(isSecret ? { autoComplete: 'new-password' } : {})} {...props} onChange={(event) => { onChange(event.target.value) }} />}
      {error !== undefined
        ? <p id={messageId} className="pm-input-invalid" role="status">{error}</p>
        : hint !== undefined ? <SettingsHint id={messageId}>{hint}</SettingsHint> : null}
    </>
  )
}

/** 开关：开关状态只看 aria-checked，样子和读屏念的不会对不上。名字由设置项的标签给（id 对上 htmlFor）。 */
export function Switch({ id, checked, onChange, disabled = false }: {
  id: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}) {
  return (
    <button id={id} type="button" role="switch" aria-checked={checked} aria-describedby={useSettingsHintId()} disabled={disabled} className="pm-switch" onClick={() => { onChange(!checked) }}>
      <span className="pm-switch-thumb" aria-hidden="true" />
    </button>
  )
}

/**
 * 步进：一组两个按钮夹着当前值，到两端那一头的按钮置灰。值变了读屏念新值（aria-live）。
 * @param labelledBy 设置项标签的 id，作这一组的名字。
 */
export function Stepper({ labelledBy, value, lessLabel, moreLabel, canLess, canMore, onStep, disabled = false }: {
  labelledBy: string
  value: ReactNode
  lessLabel: string
  moreLabel: string
  canLess: boolean
  canMore: boolean
  onStep: (direction: 1 | -1) => void
  disabled?: boolean
}) {
  return (
    <div role="group" aria-labelledby={labelledBy} aria-describedby={useSettingsHintId()} className={disabled ? 'pm-stepper pm-stepper--disabled' : 'pm-stepper'}>
      <button type="button" className="pm-stepper-btn" aria-label={lessLabel} disabled={disabled || !canLess} onClick={() => { onStep(-1) }}>−</button>
      <span className="pm-stepper-value" aria-live="polite">{value}</span>
      <button type="button" className="pm-stepper-btn" aria-label={moreLabel} disabled={disabled || !canMore} onClick={() => { onStep(1) }}>+</button>
    </div>
  )
}

/** 鼠标停在「i」上多久打开弹出：同宿主信息按钮的悬停延迟，划过去不会误弹。 */
const INFO_HOVER_MS = 300
/** 弹出和所在设置卡左右边缘至少隔开的距离：卡的左右内边距 16px 的一半，靠边时不压住卡的描边，也不显得顶出卡外。 */
const INFO_EDGE_PX = 8
/** 弹出离窗口上下边至少留的距离，下方留不够就翻到上方：同宿主说明气泡离视口边的 12px。 */
const INFO_VIEWPORT_PX = 12

/**
 * 设置项名称后的「i」：点开弹出一段背景说明，放在设置项的 info 里，
 * 不进控件的名字和 aria-describedby。开合同宿主信息按钮的说明气泡：点击钉住、再点关；鼠标停 300ms 也打开，没钉住时移开就收；
 * 点外面、Esc、Tab 都关。Esc 关钉住的弹出时焦点回按钮；悬停打开时焦点本来不在这里，不抢。Tab 照常走到下一个控件。
 * 弹出在这一项的说明下面（没有说明时在按钮正下方），左缘对齐按钮；出了所在设置卡（.pm-group-card，只用在设置卡里）就左右挪回卡里，不压住按钮，
 * 也不压住这一项的控件：往下开会压到控件（窄处控件折到说明下面）、或下方到窗口底边放不下时，整个设置项上方放得下就翻到这一项的上边之上，
 * 放不下照旧往下开（只能用在设置项 .pm-setting 里）。
 * @param label 按钮的读屏名（如「关于历史版本」）。
 * @param children 弹出的内容；分段时每段一个块级 span（弹出在 span 里，不能放 p）。
 */
export function InfoPopover({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState<false | 'hover' | 'pinned'>(false)
  const popId = useId()
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLSpanElement>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const isOpen = open !== false
  useEffect(() => () => { clearTimeout(hoverTimer.current) }, [])
  useLayoutEffect(() => {
    // 弹出每次打开都重新挂载，从 CSS 的默认位置（按钮正下方、左缘对齐）量起；往下开时让出这一项的说明（drop）
    const el = pop.current
    if (!isOpen || el === null) return
    const card = el.closest('.pm-group-card')!.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const shift = rect.right > card.right - INFO_EDGE_PX ? card.right - INFO_EDGE_PX - rect.right
      : rect.left < card.left + INFO_EDGE_PX ? card.left + INFO_EDGE_PX - rect.left : 0
    if (shift !== 0) el.style.left = `${el.offsetLeft + shift}px`
    const anchor = button.current!.getBoundingClientRect()
    // 往上开时以整个设置项的上边为锚：行右端的开关可能比「i」还高，只抬过按钮会盖住它
    const item = el.closest('.pm-setting')!
    const setting = item.getBoundingClientRect()
    // 左右排的项，说明下面还可能有状态行，让出整列文字；上下排的项只有说明
    const text = (item.querySelector('.pm-setting-text') ?? item.querySelector('.pm-setting-hint'))?.getBoundingClientRect()
    const drop = text === undefined ? 0 : Math.max(0, text.bottom - anchor.bottom)
    el.style.setProperty('--pm-info-drop', `${drop}px`)
    const control = item.querySelector('.pm-setting-control')?.getBoundingClientRect()
    const isOverControl = control !== undefined && control.top < rect.bottom + drop && control.bottom > rect.top + drop && control.left < rect.right + shift && control.right > rect.left + shift
    const isShortBelow = rect.bottom + drop > window.innerHeight - INFO_VIEWPORT_PX
    const fitsAbove = setting.top - (rect.top - anchor.bottom) - rect.height >= INFO_VIEWPORT_PX
    if ((isShortBelow || isOverControl) && fitsAbove) {
      el.dataset.side = 'top'
      el.style.setProperty('--pm-info-lift', `${anchor.top - setting.top}px`)
    }
  }, [isOpen])
  useEffect(() => {
    if (!isOpen) return
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab') { setOpen(false); return }
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      if (open === 'pinned') button.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('pointerdown', onPointer, true); document.removeEventListener('keydown', onKey) }
  }, [open])
  return (
    <span
      ref={root}
      className="pm-info"
      onMouseEnter={() => { if (!isOpen) hoverTimer.current = setTimeout(() => { setOpen('hover') }, INFO_HOVER_MS) }}
      onMouseLeave={() => { clearTimeout(hoverTimer.current); if (open === 'hover') setOpen(false) }}
    >
      <button ref={button} type="button" className="pm-info-btn" aria-label={label} aria-expanded={isOpen}
        aria-controls={isOpen ? popId : undefined} aria-describedby={isOpen ? popId : undefined}
        onClick={() => { clearTimeout(hoverTimer.current); setOpen(open === 'pinned' ? false : 'pinned') }}>
        <Icon name="info" size={11} />
      </button>
      {isOpen ? <span ref={pop} id={popId} className="pm-info-pop">{children}</span> : null}
    </span>
  )
}

/** 一项说明的「i」：读屏名是「关于」加项名，每个文案键一段。 */
export function aboutInfo(t: Translate, label: LocaleKey, paragraphs: readonly LocaleKey[]): ReactNode {
  return <InfoPopover label={t('settings.about', { label: t(label) })}>{paragraphs.map(key => <span key={key}>{t(key)}</span>)}</InfoPopover>
}

const TABBABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * 居中弹层：挂到 body，Esc 与点遮罩关闭，打开时聚焦标了 data-autofocus 的控件（没有就第一个输入框，再没有就第一个控件），关闭后焦点回到打开它的元素。
 * aria-modal：Tab / Shift+Tab 在弹层里循环，焦点跑到外面时 Tab 拉回第一个控件。
 * 给了 onBack 时标题左边多一个「‹ 返回」：同一个弹层换内容（场景弹层里的类型表单），不叠第二层。给了 badge 时跟在标题后面（如「测试中」胶囊）。
 * 换内容时用 key 重挂，打开时的聚焦随之重来。
 */
export function Dialog({ title, badge, closeLabel, onClose, footer, children, onBack, backLabel }: {
  title: string
  badge?: ReactNode
  closeLabel: string
  onClose: () => void
  footer: ReactNode
  children: ReactNode
  onBack?: (() => void) | undefined
  backLabel?: string
}) {
  const accent = useGateway().useConfig()?.accent
  const dialog = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    // 逐个元素筛，保证按文档顺序（选择器列表的查询结果有的实现不按文档顺序）
    const tabbable = () => [...dialog.current?.querySelectorAll<HTMLElement>('*') ?? []].filter(el => el.matches(TABBABLE))
    // 打开时的焦点：标了 data-autofocus 的（如确认框的「取消」）优先，其次第一个能填的输入框（跳过只读框），再次第一个可聚焦的
    const initial = tabbable().find(el => el.hasAttribute('data-autofocus')) ?? tabbable().find(el => el.matches('input:not([readonly]), textarea:not([readonly])')) ?? tabbable()[0]
    initial?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); close.current(); return }
      if (event.key !== 'Tab') return
      const items = tabbable()
      const first = items[0]
      const last = items.at(-1)
      if (first === undefined || last === undefined) return
      const active = document.activeElement
      const isInside = dialog.current?.contains(active) ?? false
      if (!isInside || (event.shiftKey ? active === first : active === last)) {
        event.preventDefault()
        const target = event.shiftKey && isInside ? last : first
        target.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); opener?.focus?.() }
  }, [])
  return createPortal((
    <div className="pm-root pm-dialog-root" role="presentation" data-pm-accent={accent}>
      <div className="pm-dialog-mask" aria-hidden="true" onClick={() => { close.current() }} />
      <div ref={dialog} className="pm-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="pm-dialog-header">
          <h2 className="pm-dialog-title">
            {onBack !== undefined ? <button type="button" className="pm-dialog-back" onClick={onBack}>{backLabel}</button> : null}
            {title}
            {badge !== undefined ? <span className="pm-dialog-badge">{badge}</span> : null}
          </h2>
          <button type="button" className="pm-dialog-close" aria-label={closeLabel} onClick={() => { close.current() }}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="m3.5 3.5 7 7m0-7-7 7" /></svg>
          </button>
        </div>
        <div className="pm-dialog-body">{children}</div>
        <div className="pm-dialog-footer">{footer}</div>
      </div>
    </div>
  ), document.body)
}

export const controlsCss = `
.pm-input {
  width: 100%; max-width: 320px; height: 34px; padding: 0 12px; border: .5px solid var(--pm-line-input);
  border-radius: var(--dsw-radius-md, 12px); background: var(--pm-bg-raised); font: inherit; font-size: 13px; line-height: 1.5; color: var(--pm-text);
}
/* 多行框按内容撑高（不支持 field-sizing 的内核里是两行高），最多约 8 行，再长在框里滚 */
.pm-input--multiline {
  max-width: none; height: auto; min-height: 56px; max-height: calc(8 * 1.5em + 13px); padding: 6px 12px; resize: vertical; field-sizing: content;
}
.pm-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.pm-input:disabled { color: var(--pm-text-3); cursor: default; }
/* 只读框：字照常显示（灰字像没填的占位提示），底色调淡表示不能改 */
.pm-input:read-only:not(:disabled) { color: var(--pm-text); background: var(--pm-bg-block); cursor: default; }
/* 暗色下可编辑框的底（layer-3）和平台灰块同色，只读框改用比弹层底更深一档的 layer-1 */
body[data-ds-dark-theme] .pm-input:read-only:not(:disabled) { background: var(--pm-bg); }
.pm-input[aria-invalid='true'] { border-color: var(--pm-error); }
.pm-input-invalid { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-error); }

.pm-dialog-root {
  position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.pm-dialog-mask { position: absolute; inset: var(--dsh-frame-chrome-top, 0px) 0 0; backdrop-filter: var(--dsw-mask-blur); background: var(--dsw-alias-bg-mask-1); }
.pm-dialog-mask, .pm-dialog { animation: pm-dialog-in 200ms cubic-bezier(0.4, 0, 0.2, 1); }
@keyframes pm-dialog-in { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-dialog-mask, .pm-dialog { animation: none; } }
.pm-dialog {
  position: relative; z-index: 1; display: flex; flex-direction: column; gap: 20px; width: min(440px, 100%); max-height: 100%;
  padding: 0 0 24px; overflow: hidden; border-radius: var(--dsw-radius-panel, 20px); background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
}
.pm-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 22px 14px 0 24px; }
.pm-dialog-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--pm-text); }
.pm-dialog-badge { margin-left: 8px; vertical-align: 2px; }
.pm-dialog-close {
  display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 0;
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--pm-text-2); cursor: pointer;
}
.pm-dialog-close:hover { background: var(--pm-hover); }
.pm-dialog-back {
  margin-right: 6px; padding: 0; border: 0; background: none; font: inherit; font-size: 13px; font-weight: 400;
  color: var(--pm-text-2); cursor: pointer;
}
.pm-dialog-back:hover { color: var(--pm-text); }
.pm-dialog-body { min-height: 0; overflow: auto; scrollbar-gutter: stable; padding: 0 24px; display: flex; flex-direction: column; gap: 14px; }
.pm-dialog-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 24px; }
.pm-field { display: flex; flex-direction: column; gap: 6px; }

/* 开关：对齐宿主 Switch（36×20，开时品牌色，关时 border-l3；滑块 120ms 平移） */
.pm-switch {
  position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px;
  background: var(--pm-line-card); cursor: pointer;
}
.pm-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.pm-switch:disabled { cursor: default; opacity: .5; }
.pm-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-switch-thumb); transition: transform 120ms ease;
}
.pm-switch[aria-checked='true'] .pm-switch-thumb { background: var(--dsw-alias-label-primary-foreground); transform: translateX(16px); }
/* 步进：分段控件同一条轨道（悬停底色、圆角 12、内边距 4），两头 28px 方按钮 */
.pm-stepper { display: inline-flex; align-items: center; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md, 12px); background: var(--pm-hover); }
.pm-stepper-btn {
  width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent;
  font: inherit; font-size: 16px; line-height: 1; color: var(--pm-text); cursor: pointer;
}
.pm-stepper-btn:hover:not(:disabled) { background: var(--pm-bg); box-shadow: var(--dsw-elevation-soft); }
.pm-stepper-btn:disabled { opacity: .4; cursor: default; }
.pm-stepper-value { min-width: 148px; padding: 0 10px; text-align: center; font-size: 13px; font-weight: 500; line-height: 28px; color: var(--pm-text); font-variant-numeric: tabular-nums; }
.pm-stepper-value small { font-size: 12px; font-weight: 400; color: var(--pm-text-2); }
.pm-stepper--disabled .pm-stepper-value { color: var(--pm-text-3); }
.pm-stepper--disabled .pm-stepper-value small { color: var(--pm-text-3); }
@media (prefers-reduced-motion: reduce) { .pm-switch-thumb { transition: none; } }

/* 项名后的「i」：ghost 小按钮 20×20、图标 11px、caption 色（同宿主操作卡片那一行）；上下各收 2px，不把项名那一行撑高 */
.pm-info { position: relative; display: inline-flex; vertical-align: middle; margin: -2px 0 -2px 2px; }
.pm-info-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border: 0;
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--pm-caption); cursor: pointer;
}
.pm-info-btn:hover, .pm-info-btn[aria-expanded='true'] { background: var(--pm-hover); }
/* 弹出：这一项的说明下面 4px（--pm-info-drop 是按钮下边到说明下边的距离）、左缘对齐按钮（出卡时由组件左右挪回；下方放不下时组件标 data-side=top，翻到整个设置项上边之上 4px，
   --pm-info-lift 是按钮上边到设置项上边的距离），
   raised 底、宿主面板投影（同作用域下拉菜单） */
.pm-info-pop {
  position: absolute; top: calc(100% + 4px + var(--pm-info-drop, 0px)); left: 0; z-index: 20; display: flex; flex-direction: column; gap: 6px;
  width: 300px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 12px); background: var(--pm-bg-raised); box-shadow: var(--dsw-elevation-panel);
  font-size: 12px; font-weight: 400; line-height: 1.5; color: var(--pm-text-2); text-align: left; white-space: normal; cursor: auto;
}
.pm-info-pop[data-side='top'] { top: auto; bottom: calc(100% + 4px + var(--pm-info-lift, 0px)); }
`
