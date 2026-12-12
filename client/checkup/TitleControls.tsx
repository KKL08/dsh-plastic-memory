/**
 * 记忆页标题行右边的体检控件，都作用于左栏选中的范围（DESIGN.md Buttons「立即体检」「自动体检按钮」、Auto Checkup Menu）：
 * 自动体检菜单（AutoCheckup.tsx）、「全部重查」和「立即体检」（RunCheckup.tsx）。
 * - 开了记忆梦境的项目或全局：自动体检菜单的位置写「已开启记忆梦境 ⇅」，点开是一小块说明（不再按频率另跑自动体检、原来的频率留着）
 *   和「查看记忆梦境」一项，没有频率选项。职责看不出的范围照旧写频率。
 * - 「全部重查」在体检进行中、范围没有记忆时不显示。
 * 体检在配置文件里关闭时，几个控件换成一行「体检已在配置文件里关闭」。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from 'react'
import { checkupKey, sameScope, type CheckupView } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { baseName, useT } from '../i18n.tsx'
import type { NavStore, PageScope } from '../nav.ts'
import { Icon } from '../ui/Icon.tsx'
import { AutoCheckup, effectiveFrequency } from './AutoCheckup.tsx'
import { isDreamsScope } from './dreams-duty.ts'
import { frequencyText } from './frequency.ts'
import { FullRecheck, RunCheckup } from './RunCheckup.tsx'
import type { CheckupRuns } from './runs.ts'
import { EDGE, MENU_WIDTH } from './ScopeMenu.tsx'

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

/**
 * 开了记忆梦境的项目或全局：标题行写「已开启记忆梦境 ⇅」，样式同自动体检按钮。点开一小块说明（关法和焦点回位同「立即体检」的说明弹层）：
 * 为什么不再按频率另跑、原来的频率留着（跟随默认的说关掉后按默认频率查），加一项「查看记忆梦境」切到本范围的记忆梦境视图。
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

export const titleControlsCss = `
.pm-head-off { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-on-text { margin: 0; padding: 6px 8px 2px; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-on-sub { margin: 0; padding: 2px 8px 8px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-on-actions { padding-top: 4px; border-top: .5px solid var(--pm-line); }
.pm-auto-option.pm-dreams-on-go { grid-template-columns: minmax(0, 1fr); }
.pm-dreams-on-go .pm-auto-option-name { grid-column: 1; }
`
