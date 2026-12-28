/**
 * 自动体检频率的菜单按钮，在顶部概况的「治理策略」一格里，每个页签都能改；作用于左栏选中的范围。「全部」的菜单分两节列出不按默认频率走的范围
 * （各带个数、每节先列 3 个，其余点「还有 N 个」在原处展开）：单独设置了的，每行能「改回跟随」，点了这一行消失、菜单不关；
 * 开了记忆梦境的，每行「去看」切到那个范围的记忆梦境视图。两节只列有记忆的范围（dreams-duty.ts）。
 * 按钮和菜单只按体检视图显示，命令成功后服务端重写体检视图，各窗口读到同一份。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type Ref, type RefObject } from 'react'
import {
  AUTO_CHECKUP_FOLLOW, AUTO_CHECKUP_MAX_DAYS, checkupKey, resolveAutoCheckup, SCOPE_KEYS,
  type AutoCheckupFrequency, type CheckupView, type Scope,
} from '../../src/gui/contract.ts'
import { isOutcomeUnknown } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { parsePositiveInt } from '../settings/config.ts'
import { Icon } from '../ui/Icon.tsx'
import { offDefaultScopes } from './dreams-duty.ts'
import { frequencyText } from './frequency.ts'
import { Check, MenuOption, ScopeMenu } from './ScopeMenu.tsx'

/** 「每 N 天」输入框起始的天数（当前不是每 N 天时）。 */
const DEFAULT_DAYS = 7
/** 「全部」菜单里每节先列几个，其余收起。 */
const SECTION_LIMIT = 3

/** 自动体检菜单底部说明里用哪个模型：设置里选的、默认模型，或存的选择读不出（体检先停下）。上一个发布版写的视图没有 selections，按 model。 */
function modelFootText(t: Translate, view: CheckupView): string {
  if (view.selections?.checkup === 'unreadable') return t('checkup.auto.foot.modelUnreadable')
  return view.model == null ? t('checkup.auto.foot.model') : t('checkup.auto.foot.modelSelected', { model: view.model.model })
}

/** 「每 N 天」的输入：只收 1–90 的整数；不合法为 undefined。 */
function parseDays(text: string): number | undefined {
  const n = parsePositiveInt(text)
  return n !== undefined && n <= AUTO_CHECKUP_MAX_DAYS ? n : undefined
}

type Choice = AutoCheckupFrequency | typeof AUTO_CHECKUP_FOLLOW

/** 一个范围实际生效的频率和是否单独设置：继承解析和服务端共用契约里的纯函数，视图里没有的新项目也按跟随算。 */
export function effectiveFrequency(view: CheckupView, scope: PageScope): { frequency: AutoCheckupFrequency; isOwn: boolean } {
  const settings = new Map<string, AutoCheckupFrequency>([[SCOPE_KEYS.all, view.defaultFrequency]])
  for (const s of view.scopes) if (s.isOwn) settings.set(checkupKey(s.scope), s.frequency)
  return resolveAutoCheckup(settings, scope)
}

/** 一个范围的自动体检叫什么：「app 的自动体检」；总览是默认频率。菜单标题、按钮的读屏名、总览概览卡共用。 */
export function autoCheckupTitle(scope: PageScope, t: Translate): string {
  return scope.kind === 'all' ? t('checkup.auto.title.all') : scope.kind === 'global' ? t('checkup.auto.title.global')
    : t('checkup.auto.title.workspace', { name: projectLabel(scope.workspacePath, t) })
}

/**
 * 「治理策略」一格里的频率按钮：写实际生效的频率（「自动体检 每 7 天」，仅手动写「手动体检」），点开菜单改。总览写的、改的是默认值；
 * 全局记忆和项目的第一项是「跟随默认（当前值）」，选具体值就是单独设置（和默认值相同也算）。改了就发 set-auto-checkup。
 */
export function AutoCheckup({ scope, nav, session, view, triggerRef }: {
  scope: PageScope
  nav: NavStore
  session: BorrowedSession
  view: CheckupView
  /** 按钮，从别处跳来时焦点落在它上面。 */
  triggerRef: RefObject<HTMLButtonElement>
}) {
  const t = useT()
  const gateway = useGateway()
  const menuId = useId()
  const [draft, setDraft] = useState('')
  const [isDirty, setDirty] = useState(false)
  /** 刚点了「改回跟随」的范围键：视图跟上之前先藏起来，命令没成功（含结果不明）再放回，按视图显示。 */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  /** 最近一次 set-auto-checkup 没成功时按钮下面那一句（没存上，或连接断了、结果不明）；关菜单不收，下次打开菜单或存上时收起。 */
  const [note, setNote] = useState<LocaleKey>()
  /** 刚点了「改回跟随」的那一行在「单独设置的」里排第几、在哪个菜单里：这一行藏掉之后据此挪焦点。 */
  const refocus = useRef<{ index: number; menu: HTMLElement } | null>(null)
  const ownList = useRef<HTMLUListElement>(null)

  const { frequency, isOwn } = effectiveFrequency(view, scope)
  const isAll = scope.kind === 'all'
  const isExplicit = isAll || isOwn
  const offDefault = isAll ? offDefaultScopes(view) : { own: [], dreams: [] }
  const owned = offDefault.own.filter(s => !hidden.has(checkupKey(s.scope)))
  const days = parseDays(draft)

  // 藏掉一行之后焦点落到仍在的一项：顶上来的下一行，没有就上一行，这一节空了就落到选中的频率选项
  useLayoutEffect(() => {
    const target = refocus.current
    if (target === null) return
    refocus.current = null
    const rows = [...ownList.current?.querySelectorAll<HTMLElement>('.pm-auto-own-back') ?? []]
    const next = rows[target.index] ?? rows[target.index - 1]
      ?? target.menu.querySelector<HTMLElement>('[data-menu-item][data-checked="true"]') ?? target.menu.querySelector<HTMLElement>('[data-menu-item]')
    next?.focus()
  }, [hidden])

  // 视图里已经不是单独设置了的，不用再藏
  useEffect(() => {
    setHidden(prev => prev.size === 0 ? prev : new Set([...prev].filter(key => view.scopes.some(s => s.isOwn && checkupKey(s.scope) === key))))
  }, [view])

  const title = autoCheckupTitle(scope, t)
  const value = frequencyText(frequency, t)
  const aria = t(isAll ? 'checkup.auto.aria' : isOwn ? 'checkup.auto.aria.own' : 'checkup.auto.aria.follow', { title, value })

  const send = (target: PageScope, choice: Choice) => {
    if (session.kind !== 'ready') return Promise.resolve(false)
    return gateway.execute(session.sessionId, { cmd: 'set-auto-checkup', scope: target, frequency: choice }).then((r) => {
      setNote(r.ok ? undefined : isOutcomeUnknown(r) ? 'command.outcomeUnknown' : 'checkup.auto.saveFailed')
      return r.ok
    })
  }
  const isDaysChecked = isExplicit && typeof frequency === 'number' && frequency > 1
  const isDraftInvalid = days === undefined
  const daysHintId = `${menuId}-days`
  const foot = isAll ? t(owned.length > 0 || offDefault.dreams.length > 0 ? 'checkup.auto.foot.allOwn' : 'checkup.auto.foot.all')
    : scope.kind === 'global' ? t('checkup.auto.foot.global') : t('checkup.auto.foot.workspace', { name: projectLabel(scope.workspacePath, t) })

  const menu = ({ close }: { close: (focusTrigger: boolean) => void }) => {
        const choose = (choice: Choice) => {
          close(true)
          void send(scope, choice)
        }
        const unfollow = (target: Scope, event: MouseEvent<HTMLButtonElement>) => {
          const key = checkupKey(target)
          // 这一行要消失：焦点先放在菜单本身，藏掉之后再落到仍在的一项（「还有 N 个」可能跟着消失）
          const menuBox = event.currentTarget.closest<HTMLElement>('[role="menu"]')
          if (menuBox !== null) {
            refocus.current = { index: owned.findIndex(s => checkupKey(s.scope) === key), menu: menuBox }
            menuBox.focus()
          }
          setHidden(prev => new Set(prev).add(key))
          void send(target, AUTO_CHECKUP_FOLLOW).then((ok) => {
            if (!ok) setHidden((prev) => { const next = new Set(prev); next.delete(key); return next })
          })
        }
        const option = (choice: Exclude<Choice, number> | 1, name: string, hint: string, isChecked: boolean) => (
          <MenuOption key={String(choice)} id={`${menuId}-${String(choice)}`} name={name} hint={hint} isChecked={isChecked} onChoose={() => { choose(choice) }} />
        )
        return (
          <>
            {isAll ? null : option(AUTO_CHECKUP_FOLLOW, t('checkup.auto.follow', { value: frequencyText(view.defaultFrequency, t) }), t('checkup.auto.follow.hint'), !isOwn)}
            {option('manual', t('checkup.auto.manual'), t('checkup.auto.manual.hint'), isExplicit && frequency === 'manual')}
            {option(1, t('checkup.auto.daily'), t('checkup.auto.daily.hint'), isExplicit && frequency === 1)}
            <div
              role="menuitemradio"
              aria-checked={isDaysChecked}
              aria-label={t('checkup.auto.days', { n: days === undefined ? 'N' : formatNumber(days) })}
              className="pm-auto-option"
              onClick={(event) => { if (event.target !== event.currentTarget.querySelector('input') && days !== undefined) choose(days) }}
            >
              <Check isChecked={isDaysChecked} />
              <span className="pm-auto-option-name">
                {t('checkup.auto.days.before')}
                <input
                  type="text"
                  inputMode="numeric"
                  className="pm-auto-days"
                  value={draft}
                  tabIndex={-1}
                  data-menu-item=""
                  data-checked={isDaysChecked}
                  // 外层的 menuitemradio 收不到焦点，选中状态并进输入框的名称里，焦点在这里也念得出
                  aria-label={t(isDaysChecked ? 'checkup.auto.days.input.checked' : 'checkup.auto.days.input')}
                  aria-describedby={daysHintId}
                  {...(isDraftInvalid ? { 'aria-invalid': true } : {})}
                  onChange={(event) => { setDraft(event.target.value); setDirty(true) }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    if (days !== undefined) choose(days)
                  }}
                />
                {t('checkup.auto.days.after')}
              </span>
              <span id={daysHintId} className={isDraftInvalid ? 'pm-auto-option-hint pm-auto-option-hint--invalid' : 'pm-auto-option-hint'} role={isDraftInvalid ? 'status' : undefined}>
                {isDraftInvalid ? t('checkup.auto.days.invalid') : t('checkup.auto.days.hint')}
              </span>
            </div>
            {owned.length > 0
              ? (
                <MenuSection
                  listRef={ownList}
                  title={t('checkup.auto.own.titleCount', { n: formatNumber(owned.length) })}
                  rows={owned.map(s => ({
                    scope: s.scope,
                    label: t('checkup.auto.own.row', { name: scopeLabel(s.scope, t), value: frequencyText(s.frequency, t) }),
                    action: t('checkup.auto.own.back'),
                    actionAria: t('checkup.auto.own.backAria', { name: scopeLabel(s.scope, t) }),
                    onAction: (event: MouseEvent<HTMLButtonElement>) => { unfollow(s.scope, event) },
                  }))}
                />
              )
              : null}
            {offDefault.dreams.length > 0
              ? (
                <MenuSection
                  title={t('checkup.auto.dreams.titleCount', { n: formatNumber(offDefault.dreams.length) })}
                  rows={offDefault.dreams.map(s => ({
                    scope: s.scope,
                    label: scopeLabel(s.scope, t),
                    action: t('checkup.auto.dreams.go'),
                    actionAria: t('checkup.auto.dreams.goAria', { name: scopeLabel(s.scope, t) }),
                    onAction: () => {
                      close(false)
                      nav.update({ scope: s.scope, view: 'dreams', memoryId: undefined })
                    },
                  }))}
                />
              )
              : null}
          </>
        )
  }
  return (
    <>
      <ScopeMenu
        {...(frequency === 'manual'
          ? { value: t(isAll ? 'checkup.overview.defaultManual' : 'checkup.overview.manual') }
          : { label: t(isAll ? 'checkup.overview.defaultAuto' : 'checkup.auto'), value })}
        aria={aria}
        title={title}
        foot={t('checkup.auto.foot', { scope: foot, model: modelFootText(t, view) })}
        triggerRef={triggerRef}
        onOpen={() => {
          setNote(undefined)
          setDraft(typeof frequency === 'number' && frequency > 1 ? String(frequency) : String(DEFAULT_DAYS))
          setDirty(false)
        }}
        // 点菜单外、焦点离开菜单：改过的合法天数生效（失焦生效）
        onDismiss={() => { if (isDirty && days !== undefined) void send(scope, days) }}
      >
        {menu}
      </ScopeMenu>
      {note === undefined ? null : <p className="pm-auto-failed" role="status">{t(note)}</p>}
    </>
  )
}

/**
 * 「全部」菜单里的一节：带个数的标题，每行范围名加一个行尾动作。先列 SECTION_LIMIT 个，其余收成「还有 N 个」，
 * 点了在原处展开（再点收起），按钮带 aria-expanded。
 */
function MenuSection({ title, rows, listRef }: {
  title: string
  listRef?: Ref<HTMLUListElement>
  rows: ReadonlyArray<{ scope: Scope; label: string; action: string; actionAria: string; onAction: (event: MouseEvent<HTMLButtonElement>) => void }>
}) {
  const t = useT()
  const id = useId()
  const [isExpanded, setExpanded] = useState(false)
  const hiddenCount = rows.length - SECTION_LIMIT
  const shown = isExpanded || hiddenCount <= 0 ? rows : rows.slice(0, SECTION_LIMIT)
  return (
    <ul ref={listRef} role="group" aria-labelledby={`${id}-title`} className="pm-auto-own">
      <li role="none" id={`${id}-title`} className="pm-auto-own-title">{title}</li>
      {shown.map(({ scope, label, action, actionAria, onAction }) => (
        <li role="none" key={checkupKey(scope)} className="pm-auto-own-row">
          <span className="pm-auto-own-label">{label}</span>
          <button type="button" role="menuitem" tabIndex={-1} data-menu-item="" className="pm-link pm-auto-own-back" aria-label={actionAria} onClick={onAction}>
            {action}
          </button>
        </li>
      ))}
      {hiddenCount > 0
        ? (
          <li role="none" className="pm-auto-own-row">
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-menu-item=""
              className="pm-link pm-auto-more"
              aria-expanded={isExpanded}
              onClick={() => { setExpanded(!isExpanded) }}
            >
              {isExpanded ? t('checkup.auto.section.less') : t('checkup.auto.section.more', { n: formatNumber(hiddenCount) })}
              <Icon name={isExpanded ? 'chevronUp' : 'chevronDown'} size={12} />
            </button>
          </li>
        )
        : null}
    </ul>
  )
}

export const autoCheckupCss = `
.pm-auto-more { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; }
.pm-auto-option-hint--invalid { color: var(--pm-error); }
.pm-auto-days {
  width: 52px; height: 26px; box-sizing: border-box; padding: 0 8px; border: .5px solid var(--pm-line-input); border-radius: var(--dsw-radius-sm, 8px);
  background: var(--pm-bg); font: inherit; font-size: 13px; color: var(--pm-text);
}
.pm-auto-days:focus-visible { outline: none; border-color: var(--pm-focus); }
.pm-auto-days[aria-invalid='true'] { border-color: var(--pm-error); }
`
