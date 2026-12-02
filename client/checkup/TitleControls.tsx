/**
 * 记忆页标题行右边的两个控件，都作用于左栏选中的范围（DESIGN.md Buttons「立即体检」「自动体检按钮」、Auto Checkup Menu）：
 * - 「自动体检 ⌄」写实际生效的频率，点开菜单改。「全部」的值是默认值；全局和项目的第一项是「跟随全部（当前值）」，
 *   选具体值就是单独设置（和默认值相同也算）。「全部」的菜单分两节列出不按默认频率走的范围（各带个数、每节先列 3 个，
 *   其余点「还有 N 个」在原处展开）：单独设置了的，每行能「改回跟随」，点了这一行消失、菜单不关；开了记忆梦境的，每行「去看」
 *   切到那个范围的记忆梦境视图。两节只列有记忆的范围，和状态条同一个口径（dreams-duty.ts）。
 *   改了就发 set-auto-checkup；按钮和菜单只按体检视图显示，命令成功后服务端重写体检视图，各窗口读到同一份。
 * - 开了记忆梦境的项目或全局：同一位置写「已开启记忆梦境 ⇅」，点开是一小块说明（不再按频率另跑自动体检、原来的频率留着）
 *   和「查看记忆梦境」一项，没有频率选项。职责看不出的范围照旧写频率。
 * - 「立即体检」查这个范围，进行中显示「体检中…」并禁用（来源见 runs.ts），悬停写会查谁、记忆越多 token 越多。
 *   范围里还没有活跃记忆时不发命令，在按钮处弹出一句说明（弹层的关法和焦点回位同自动体检菜单）；按钮不置灰。
 *   体检平时只查新的、改过的记忆；旁边的「全部重查」弹出确认，确认后连没改过的也重新交给模型查（体检进行中、范围没有记忆时不显示）。
 * 体检在配置文件里关闭时，两个控件换成一行「体检已在配置文件里关闭」。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type FocusEvent, type MouseEvent, type ReactNode, type Ref } from 'react'
import {
  AUTO_CHECKUP_FOLLOW, AUTO_CHECKUP_MAX_DAYS, checkupKey, resolveAutoCheckup, sameScope, SCOPE_KEYS,
  type AutoCheckupFrequency, type CheckupView, type Scope,
} from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatNumber, useT, type Translate } from '../i18n.tsx'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { parsePositiveInt } from '../settings/config.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import { isDreamsHolding, type CheckupRuns } from './runs.ts'
import { isDreamsScope, offDefaultScopes } from './dreams-duty.ts'

/** 「每 N 天」输入框起始的天数（当前不是每 N 天时）。 */
const DEFAULT_DAYS = 7
/** 菜单宽度与离视口左缘的最小距离：右对齐会伸出左缘时（窄窗口里控件折到第二行）改成左对齐。 */
const MENU_WIDTH = 272
const EDGE = 8
/** 「立即体检」说明弹层的宽度：右对齐伸出视口左缘时同样改左对齐。 */
const NOTE_WIDTH = 240
/** 「全部」菜单里每节先列几个，其余收起。 */
const SECTION_LIMIT = 3

export function TitleControls({ scope, nav, session, runs, checkups, isGovernanceEnabled, projectCount, isEmpty }: {
  scope: PageScope
  /** 「查看记忆梦境」「去看」切范围和视图用。 */
  nav: NavStore
  session: BorrowedSession
  runs: CheckupRuns
  /** 体检视图；还没读到时不画「自动体检」。 */
  checkups: CheckupView | undefined
  /** 配置文件里的 `governance.enabled`（读视图里的）。 */
  isGovernanceEnabled: boolean
  /** 「全部」体检会查几个项目（有活跃记忆的；标题行「N 个项目和全局」还算只剩最近删除的，可能更多）。 */
  projectCount: number
  /** 范围里没有活跃记忆（记忆查看的数据读到了、条数为 0）：点「立即体检」只弹说明。undefined = 数据还没读到，先不画「全部重查」。 */
  isEmpty: boolean | undefined
}) {
  const t = useT()
  if (!isGovernanceEnabled) return <p className="pm-head-off">{t('settings.governanceOff')}</p>
  return (
    <>
      {/* 换范围时收起菜单、清掉没生效的草稿 */}
      {checkups === undefined ? null
        : scope.kind !== 'all' && isDreamsScope(checkups.scopes.find(s => sameScope(s.scope, scope))?.checkupDuty)
          ? <DreamsOn key={`dreams:${checkupKey(scope)}`} scope={scope} nav={nav} view={checkups} />
          : <AutoCheckup key={checkupKey(scope)} scope={scope} nav={nav} session={session} view={checkups} />}
      {/* 换范围时收起说明弹层 */}
      {isEmpty !== false || runs.busyScope(scope) !== undefined ? null : <FullRecheck key={`recheck:${checkupKey(scope)}`} scope={scope} runs={runs} />}
      <RunCheckup key={`run:${checkupKey(scope)}`} scope={scope} runs={runs} checkups={checkups} projectCount={projectCount} isEmpty={isEmpty === true} />
    </>
  )
}

/** 占着范围的说明：记忆梦境在跑时说记忆梦境，否则说体检。 */
function busyHint(scope: PageScope, isDreams: boolean, t: Translate): string {
  if (isDreams) return scope.kind === 'global' ? t('checkup.run.busy.dreams.global') : t('checkup.run.busy.dreams.workspace', { name: scope.kind === 'workspace' ? baseName(scope.workspacePath) : '' })
  return scope.kind === 'all' ? t('checkup.run.busy.all')
    : scope.kind === 'global' ? t('checkup.run.busy.global')
      : t('checkup.run.busy.workspace', { name: baseName(scope.workspacePath) })
}

/** 本窗口在整理这个范围的索引时的说明。 */
function organizingHint(scope: PageScope, t: Translate): string {
  return scope.kind === 'workspace' ? t('checkup.run.busy.organize.workspace', { name: baseName(scope.workspacePath) }) : t('checkup.run.busy.organize.global')
}

function RunCheckup({ scope, runs, checkups, projectCount, isEmpty }: { scope: PageScope; runs: CheckupRuns; checkups: CheckupView | undefined; projectCount: number; isEmpty: boolean }) {
  const t = useT()
  const noteId = useId()
  const [isNoteOpen, setNoteOpen] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const note = useRef<HTMLDivElement>(null)
  const busy = runs.busyScope(scope)
  const isOrganizing = busy !== undefined && runs.isOrganizing(busy)
  const isDreams = busy !== undefined && !isOrganizing && isDreamsHolding(checkups, busy)
  const hint = scope.kind === 'all' ? t(projectCount === 1 ? 'checkup.run.hint.all.one' : 'checkup.run.hint.all', { n: formatNumber(projectCount) })
    : scope.kind === 'global' ? t('checkup.run.hint.global')
      : t('checkup.run.hint.workspace', { name: baseName(scope.workspacePath) })
  const button = () => root.current?.querySelector<HTMLButtonElement>('.pm-run') ?? null
  const close = (focusButton: boolean) => {
    setNoteOpen(false)
    if (focusButton) button()?.focus()
  }

  // 打开时焦点落进弹层，Esc 才关得掉
  useLayoutEffect(() => {
    if (isNoteOpen) note.current?.focus()
  }, [isNoteOpen])
  useEffect(() => {
    if (!isNoteOpen) return
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(false) }
    document.addEventListener('pointerdown', onPointer, true)
    return () => { document.removeEventListener('pointerdown', onPointer, true) }
  }, [isNoteOpen])

  const onClick = () => {
    if (!isEmpty) { runs.run(scope); return }
    if (isNoteOpen) { close(false); return }
    setStartAligned((button()?.getBoundingClientRect().right ?? Infinity) - NOTE_WIDTH < EDGE)
    setNoteOpen(true)
  }
  const onNoteBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next !== null && !root.current?.contains(next)) close(false)
  }
  const text = scope.kind === 'all' ? t('checkup.run.empty.all') : scope.kind === 'global' ? t('checkup.run.empty.global') : t('checkup.run.empty.workspace')
  return (
    <div ref={root} className="pm-run-wrap">
      <Button
        className={busy === undefined ? 'pm-run' : 'pm-run pm-run--busy'}
        title={hint}
        unavailable={busy === undefined ? undefined : isOrganizing ? organizingHint(busy, t) : busyHint(busy, isDreams, t)}
        aria-haspopup={isEmpty ? 'dialog' : undefined}
        aria-expanded={isEmpty ? isNoteOpen : undefined}
        aria-controls={isNoteOpen ? noteId : undefined}
        onClick={onClick}
      >
        {busy === undefined
          ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />
            </svg>
          )
          : <span className="pm-run-spinner" aria-hidden="true" />}
        {busy === undefined ? t('checkup.run') : isOrganizing ? t('checkup.running.organize') : isDreams ? t('checkup.running.dreams') : t('checkup.running')}
      </Button>
      {isNoteOpen
        ? (
          <div
            ref={note}
            id={noteId}
            role="dialog"
            aria-labelledby={`${noteId}-text`}
            tabIndex={-1}
            className={isStartAligned ? 'pm-run-note pm-run-note--start' : 'pm-run-note'}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(true) } }}
            onBlur={onNoteBlur}
          >
            <p id={`${noteId}-text`} className="pm-run-note-text">{text}</p>
          </div>
        )
        : null}
    </div>
  )
}

/**
 * 「全部重查」：点了弹出确认（关法和焦点回位同「立即体检」的说明弹层），确认后发带 isFullRecheck 的体检。
 * 体检一开始这个按钮就不画了，确认时焦点先移到同一行的体检按钮（随即显示「体检中…」）。
 */
function FullRecheck({ scope, runs }: { scope: PageScope; runs: CheckupRuns }) {
  const t = useT()
  const dialogId = useId()
  const [isOpen, setOpen] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const button = () => root.current?.querySelector<HTMLButtonElement>('.pm-recheck') ?? null
  const close = (focusButton: boolean) => {
    setOpen(false)
    if (focusButton) button()?.focus()
  }
  useLayoutEffect(() => {
    if (isOpen) dialog.current?.querySelector<HTMLButtonElement>('.pm-recheck-confirm')?.focus()
  }, [isOpen])
  useEffect(() => {
    if (!isOpen) return
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(false) }
    document.addEventListener('pointerdown', onPointer, true)
    return () => { document.removeEventListener('pointerdown', onPointer, true) }
  }, [isOpen])
  const toggle = () => {
    if (isOpen) { close(false); return }
    setStartAligned((button()?.getBoundingClientRect().right ?? Infinity) - NOTE_WIDTH < EDGE)
    setOpen(true)
  }
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next !== null && !root.current?.contains(next)) close(false)
  }
  const confirm = () => {
    close(false)
    root.current?.parentElement?.querySelector<HTMLButtonElement>('.pm-run')?.focus()
    runs.run(scope, { isFullRecheck: true })
  }
  return (
    <div ref={root} className="pm-run-wrap">
      <Button variant="ghost" className="pm-recheck" aria-haspopup="dialog" aria-expanded={isOpen} aria-controls={isOpen ? dialogId : undefined} onClick={toggle}>
        {t('checkup.recheck')}
      </Button>
      {isOpen
        ? (
          <div
            ref={dialog}
            id={dialogId}
            role="dialog"
            aria-labelledby={`${dialogId}-text`}
            tabIndex={-1}
            className={isStartAligned ? 'pm-run-note pm-run-note--start' : 'pm-run-note'}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(true) } }}
            onBlur={onBlur}
          >
            <p id={`${dialogId}-text`} className="pm-run-note-text">{t('checkup.recheck.confirm.text')}</p>
            <div className="pm-recheck-actions">
              <Button size="sm" variant="ghost" onClick={() => { close(true) }}>{t('checkup.recheck.cancel')}</Button>
              <Button size="sm" variant="primary" className="pm-recheck-confirm" onClick={confirm}>{t('checkup.recheck.confirm')}</Button>
            </div>
          </div>
        )
        : null}
    </div>
  )
}

/** 频率的叫法：仅手动 / 每天 / 每 N 天。 */
export function frequencyText(frequency: AutoCheckupFrequency, t: Translate): string {
  return frequency === 'manual' ? t('checkup.auto.manual') : frequency === 1 ? t('checkup.auto.daily') : t('checkup.auto.days', { n: formatNumber(frequency) })
}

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
function effectiveFrequency(view: CheckupView, scope: PageScope): { frequency: AutoCheckupFrequency; isOwn: boolean } {
  const settings = new Map<string, AutoCheckupFrequency>([[SCOPE_KEYS.all, view.defaultFrequency]])
  for (const s of view.scopes) if (s.isOwn) settings.set(checkupKey(s.scope), s.frequency)
  return resolveAutoCheckup(settings, scope)
}

function AutoCheckup({ scope, nav, session, view }: { scope: PageScope; nav: NavStore; session: BorrowedSession; view: CheckupView }) {
  const t = useT()
  const gateway = useGateway()
  const menuId = useId()
  const [draft, setDraft] = useState('')
  const [isDirty, setDirty] = useState(false)
  /** 刚点了「改回跟随」的范围键：视图跟上之前先藏起来，命令失败再放回。 */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  /** 最近一次 set-auto-checkup 没成功：按钮旁写一句，下一次成功或关菜单后收起。 */
  const [isFailed, setFailed] = useState(false)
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

  const title = isAll ? t('checkup.auto.title.all') : scope.kind === 'global' ? t('checkup.auto.title.global')
    : t('checkup.auto.title.workspace', { name: baseName(scope.workspacePath) })
  const value = frequencyText(frequency, t)
  const aria = t(isAll ? 'checkup.auto.aria' : isOwn ? 'checkup.auto.aria.own' : 'checkup.auto.aria.follow', { title, value })

  const send = (target: PageScope, choice: Choice) => {
    if (session.kind !== 'ready') return Promise.resolve(false)
    return gateway.execute(session.sessionId, { cmd: 'set-auto-checkup', scope: target, frequency: choice }).then((r) => {
      setFailed(!r.ok)
      return r.ok
    })
  }
  const isDaysChecked = isExplicit && typeof frequency === 'number' && frequency > 1
  const isDraftInvalid = days === undefined
  const daysHintId = `${menuId}-days`
  const foot = isAll ? t(owned.length > 0 || offDefault.dreams.length > 0 ? 'checkup.auto.foot.allOwn' : 'checkup.auto.foot.all')
    : scope.kind === 'global' ? t('checkup.auto.foot.global') : t('checkup.auto.foot.workspace', { name: baseName(scope.workspacePath) })

  return (
    <ScopeMenu
      label={t('checkup.auto')}
      value={value}
      aria={aria}
      title={title}
      foot={t('checkup.auto.foot', { scope: foot, model: modelFootText(t, view) })}
      failedNote={isFailed ? t('checkup.auto.saveFailed') : undefined}
      onOpen={() => {
        setDraft(typeof frequency === 'number' && frequency > 1 ? String(frequency) : String(DEFAULT_DAYS))
        setDirty(false)
      }}
      // 点菜单外、焦点离开菜单：改过的合法天数生效（失焦生效）
      onDismiss={() => { if (isDirty && days !== undefined) void send(scope, days) }}
      onClose={() => { setFailed(false) }}
    >
      {({ close }) => {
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
      }}
    </ScopeMenu>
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

/**
 * 开了记忆梦境的项目或全局：标题行写「已开启记忆梦境 ⇅」，样式同自动体检按钮。点开一小块说明（关法和焦点回位同「立即体检」的说明弹层）：
 * 为什么不再按频率另跑、原来的频率留着（跟随「全部」的说关掉后按「全部」查），加一项「查看记忆梦境」切到本范围的记忆梦境视图。
 */
function DreamsOn({ scope, nav, view }: { scope: Exclude<PageScope, { kind: 'all' }>; nav: NavStore; view: CheckupView }) {
  const t = useT()
  const noteId = useId()
  const [isOpen, setOpen] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const note = useRef<HTMLDivElement>(null)
  // 按视图里同一个范围的键查频率：导航来的路径可能多一个末尾分隔符
  const { frequency, isOwn } = effectiveFrequency(view, view.scopes.find(s => sameScope(s.scope, scope))?.scope ?? scope)
  const title = scope.kind === 'global' ? t('checkup.auto.title.global') : t('checkup.auto.title.workspace', { name: baseName(scope.workspacePath) })
  const close = (focusTrigger: boolean) => {
    setOpen(false)
    if (focusTrigger) trigger.current?.focus()
  }
  useLayoutEffect(() => {
    if (isOpen) note.current?.querySelector<HTMLButtonElement>('[data-menu-item]')?.focus()
  }, [isOpen])
  useEffect(() => {
    if (!isOpen) return
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(false) }
    document.addEventListener('pointerdown', onPointer, true)
    return () => { document.removeEventListener('pointerdown', onPointer, true) }
  }, [isOpen])
  const toggle = () => {
    if (isOpen) { close(false); return }
    setStartAligned((trigger.current?.getBoundingClientRect().right ?? Infinity) - MENU_WIDTH < EDGE)
    setOpen(true)
  }
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (next !== null && !root.current?.contains(next)) close(false)
  }
  return (
    <div ref={root} className="pm-auto">
      <button
        ref={trigger}
        type="button"
        className="pm-auto-trigger"
        aria-label={t('checkup.auto.aria', { title, value: t('checkup.auto.dreamsOn') })}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? noteId : undefined}
        onClick={toggle}
      >
        <span className="pm-auto-value">{t('checkup.auto.dreamsOn')}</span>
        <Icon name="chevronsUpDown" size={14} />
      </button>
      {isOpen
        ? (
          <div
            ref={note}
            id={noteId}
            role="dialog"
            aria-labelledby={`${noteId}-text`}
            aria-describedby={`${noteId}-sub`}
            tabIndex={-1}
            className={isStartAligned ? 'pm-auto-menu pm-auto-menu--start' : 'pm-auto-menu'}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(true) } }}
            onBlur={onBlur}
          >
            <p id={`${noteId}-text`} className="pm-dreams-on-text">{t(scope.kind === 'global' ? 'checkup.auto.dreamsNote.global' : 'checkup.auto.dreamsNote.workspace')}</p>
            <p id={`${noteId}-sub`} className="pm-dreams-on-sub">{isOwn ? t('checkup.auto.dreamsNote.own', { value: frequencyText(frequency, t) }) : t('checkup.auto.dreamsNote.follow')}</p>
            <div className="pm-dreams-on-actions">
              <button
                type="button"
                data-menu-item=""
                className="pm-auto-option pm-dreams-on-go"
                onClick={() => {
                  close(false)
                  nav.update({ scope, view: 'dreams', memoryId: undefined })
                }}
              >
                <span className="pm-auto-option-name">{t('checkup.auto.dreamsNote.view')}</span>
              </button>
            </div>
          </div>
        )
        : null}
    </div>
  )
}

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

/**
 * 按范围设一个值的菜单外壳（自动体检、记忆梦境、回看补记共用，DESIGN.md Auto Checkup Menu）：透明按钮写名称和当前值，点开菜单；
 * 打开时焦点落在选中项，上下键在项间移动、回车空格当场选中、Esc 关并把焦点放回按钮，点菜单外或焦点离开时收起（先调 onDismiss）。
 * 缺省右对齐，会伸出视口左缘时改左对齐；align 给 start 时一律左对齐（按钮在所在区域左侧时用）。菜单内容由 children 画，拿到关菜单和列出菜单项的函数。
 * dimNote：这个值此刻不生效的原因：按钮变淡、标成不可用，悬停和读屏念出它，菜单打不开。
 */
export function ScopeMenu({ label, value, aria, title, foot, failedNote, dimNote, align = 'end', onOpen, onDismiss, onClose, children }: {
  label: string
  value: string
  aria: string
  title: string
  foot: string
  /** 上次保存没成功的提示，按钮旁写一句。 */
  failedNote?: string | undefined
  dimNote?: string | undefined
  /** 菜单靠按钮哪一边展开。 */
  align?: 'start' | 'end'
  onOpen?: () => void
  onDismiss?: () => void
  onClose?: () => void
  children: (menu: { close: (focusTrigger: boolean) => void }) => ReactNode
}) {
  const menuId = useId()
  const [isOpen, setOpen] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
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

  // 打开时焦点落在选中项（每 N 天落在输入框）；菜单最多到视口底边，长了在菜单里滚动
  useLayoutEffect(() => {
    if (!isOpen) return
    const box = menu.current
    if (box !== null) box.style.maxHeight = `${Math.max(0, window.innerHeight - box.getBoundingClientRect().top - EDGE)}px`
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
    if (dimNote !== undefined) return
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
        className={dimNote === undefined ? 'pm-auto-trigger' : 'pm-auto-trigger pm-auto-trigger--dim'}
        aria-label={dimNote === undefined ? aria : `${aria} ${dimNote}`}
        title={dimNote}
        aria-disabled={dimNote === undefined ? undefined : true}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={toggle}
      >
        <span>{label}</span>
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
            className={isStartAligned ? 'pm-auto-menu pm-auto-menu--start' : 'pm-auto-menu'}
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

export function Check({ isChecked }: { isChecked: boolean }) {
  return (
    <span className="pm-auto-check" aria-hidden="true">
      {isChecked
        ? <Icon name="check" size={14} />
        : null}
    </span>
  )
}

export const titleControlsCss = `
.pm-head-off { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-btn.pm-run {
  height: 30px; gap: 6px; padding: 0 12px; border: 0; border-radius: var(--dsw-radius-md, 12px);
  background: var(--pm-hover); font-weight: 600; color: var(--pm-text);
}
.pm-btn.pm-run:hover:not([aria-disabled='true']), .pm-btn.pm-run:active:not([aria-disabled='true']) { background: var(--pm-pressed); }
.pm-btn.pm-run--busy, .pm-btn.pm-run--busy[aria-disabled='true'] { opacity: 1; font-weight: 400; color: var(--pm-text-2); }
.pm-run-spinner {
  width: 12px; height: 12px; border-radius: 999px; border: 1.5px solid currentColor; border-right-color: transparent;
  animation: pm-run-spin .8s linear infinite;
}
@keyframes pm-run-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .pm-run-spinner { animation: none; } }
.pm-run-wrap { position: relative; display: inline-flex; }
/* 标题行的两个弹层：「立即体检」旁的说明、自动体检菜单，挂在触发按钮下方右对齐（--start 左对齐） */
.pm-run-note, .pm-auto-menu {
  position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; border-radius: 14px;
  background: var(--pm-bg-raised); box-shadow: var(--dsw-elevation-panel); outline: none; text-align: left;
}
.pm-run-note--start, .pm-auto-menu--start { right: auto; left: 0; }
.pm-run-note { width: 240px; box-sizing: border-box; padding: 10px 12px; }
.pm-run-note-text { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-recheck-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
.pm-auto { position: relative; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
.pm-auto-failed { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-auto-trigger {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px 0 10px; border: 0; border-radius: var(--dsw-radius-md, 12px);
  background: transparent; font: inherit; font-size: 13px; line-height: 1.5; white-space: nowrap; color: var(--pm-text-2); cursor: pointer;
}
.pm-auto-trigger:hover, .pm-auto-trigger[aria-expanded='true'] { background: var(--pm-hover); }
.pm-auto-trigger--dim { cursor: not-allowed; }
.pm-auto-trigger--dim:hover { background: transparent; }
.pm-auto-trigger--dim .pm-auto-value { color: var(--pm-text-2); }
.pm-auto-value { color: var(--pm-text); }
.pm-auto-menu { width: 272px; padding: 6px; display: flex; flex-direction: column; }
/* 菜单长过可视区域时在菜单里滚动（max-height 由打开时按菜单位置量出） */
.pm-auto-menu[role='menu'] { overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; }
.pm-auto-more { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; }
.pm-dreams-on-text { margin: 0; padding: 6px 8px 2px; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-on-sub { margin: 0; padding: 2px 8px 8px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-on-actions { padding-top: 4px; border-top: .5px solid var(--pm-line); }
.pm-auto-option.pm-dreams-on-go { grid-template-columns: minmax(0, 1fr); }
.pm-dreams-on-go .pm-auto-option-name { grid-column: 1; }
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
.pm-auto-option-hint--invalid { color: var(--pm-error); }
.pm-auto-days {
  width: 52px; height: 26px; box-sizing: border-box; padding: 0 8px; border: .5px solid var(--pm-line-input); border-radius: var(--dsw-radius-sm, 8px);
  background: var(--pm-bg); font: inherit; font-size: 13px; color: var(--pm-text);
}
.pm-auto-days:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.pm-auto-days[aria-invalid='true'] { border-color: var(--pm-error); }
.pm-auto-own { margin: 4px 0 0; padding: 6px 0 0; list-style: none; border-top: .5px solid var(--pm-line); }
.pm-auto-own-title { padding: 2px 8px 4px; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-auto-own-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px; font-size: 13px; line-height: 1.5; }
.pm-auto-own-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-auto-own-back { flex-shrink: 0; font-size: 12px; }
.pm-auto-menu-foot { margin: 4px 0 0; padding: 8px 8px 4px; border-top: .5px solid var(--pm-line); font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
