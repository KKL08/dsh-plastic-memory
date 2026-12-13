/**
 * 手动体检的两个按钮：「立即体检」和「全部重查」，以及手动按钮「立即体检」「立即运行」共用的样式（DESIGN.md Buttons「立即体检」）。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from 'react'
import type { CheckupView } from '../../src/gui/contract.ts'
import { baseName, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { PageScope } from '../nav.ts'
import { Button } from '../ui/Button.tsx'
import { isDreamsHolding, type CheckupRuns } from './runs.ts'
import { EDGE } from './ScopeMenu.tsx'

/** 「立即体检」说明弹层的宽度：右对齐伸出视口左缘时同样改左对齐。 */
const NOTE_WIDTH = 240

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

/** 手动按钮「立即体检」「立即运行」前的图标：平时是一段脉搏线，进行中换成转圈。 */
export function RunIcon({ isBusy }: { isBusy: boolean }) {
  if (isBusy) return <span className="pm-run-spinner" aria-hidden="true" />
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />
    </svg>
  )
}

/**
 * 「立即体检」：查这个范围，进行中显示「体检中…」并禁用（来源见 runs.ts），悬停写会查谁、记忆越多 token 越多。
 * 范围里还没有活跃记忆时不发命令，在按钮处弹出一句说明（弹层的关法和焦点回位同自动体检菜单）；按钮不置灰。
 */
export function RunCheckup({ scope, runs, checkups, projectCount, isEmpty }: { scope: PageScope; runs: CheckupRuns; checkups: CheckupView | undefined; projectCount: number; isEmpty: boolean }) {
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
        <RunIcon isBusy={busy !== undefined} />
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
 * 「⋯」：点开一个小菜单，里面是「全部重查」；选了在同一个弹层里换成确认（关法和焦点回位同「立即体检」的说明弹层），
 * 确认后发带 isFullRecheck 的体检。体检一开始这个按钮就不画了，确认时焦点先移到同一行的体检按钮（随即显示「体检中…」）。
 */
export function FullRecheck({ scope, runs }: { scope: PageScope; runs: CheckupRuns }) {
  const t = useT()
  const dialogId = useId()
  const [isOpen, setOpen] = useState(false)
  const [isConfirming, setConfirming] = useState(false)
  const [isStartAligned, setStartAligned] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const button = () => root.current?.querySelector<HTMLButtonElement>('.pm-recheck') ?? null
  const close = (focusButton: boolean) => {
    setOpen(false)
    setConfirming(false)
    if (focusButton) button()?.focus()
  }
  useLayoutEffect(() => {
    if (isOpen) dialog.current?.querySelector<HTMLButtonElement>(isConfirming ? '.pm-recheck-confirm' : '.pm-recheck-item')?.focus()
  }, [isOpen, isConfirming])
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
      <Button variant="icon" className="pm-recheck" aria-label={t('checkup.more')} title={t('checkup.more')} aria-haspopup="dialog" aria-expanded={isOpen} aria-controls={isOpen ? dialogId : undefined} onClick={toggle}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.5" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="12.5" cy="8" r="1.1" />
        </svg>
      </Button>
      {isOpen
        ? (
          <div
            ref={dialog}
            id={dialogId}
            role="dialog"
            aria-label={isConfirming ? undefined : t('checkup.more')}
            aria-labelledby={isConfirming ? `${dialogId}-text` : undefined}
            tabIndex={-1}
            className={[isStartAligned ? 'pm-run-note pm-run-note--start' : 'pm-run-note', isConfirming ? '' : 'pm-run-note--menu'].filter(Boolean).join(' ')}
            onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(true) } }}
            onBlur={onBlur}
          >
            {isConfirming
              ? (
                <>
                  <p id={`${dialogId}-text`} className="pm-run-note-text">{t('checkup.recheck.confirm.text')}</p>
                  <div className="pm-recheck-actions">
                    <Button size="sm" variant="ghost" onClick={() => { close(true) }}>{t('checkup.recheck.cancel')}</Button>
                    <Button size="sm" variant="primary" className="pm-recheck-confirm" onClick={confirm}>{t('checkup.recheck.confirm')}</Button>
                  </div>
                </>
              )
              : (
                <button type="button" className="pm-auto-option pm-recheck-item" onClick={() => { setConfirming(true) }}>
                  <span className="pm-auto-option-name">{t('checkup.recheck')}</span>
                </button>
              )}
          </div>
        )
        : null}
    </div>
  )
}

export const runCheckupCss = `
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
/* 「立即体检」旁的说明、「全部重查」的确认，挂在触发按钮下方右对齐（--start 左对齐） */
.pm-run-note {
  position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; border-radius: 14px;
  background: var(--pm-bg-raised); box-shadow: var(--dsw-elevation-panel); outline: none; text-align: left;
}
.pm-run-note--start { right: auto; left: 0; }
.pm-run-note { width: 240px; box-sizing: border-box; padding: 10px 12px; }
.pm-run-note-text { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-recheck-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
/* 「⋯」点开时是一小块菜单 */
.pm-run-note--menu { width: auto; min-width: 160px; padding: 4px; }
.pm-auto-option.pm-recheck-item { width: 100%; grid-template-columns: minmax(0, 1fr); border: 0; background: none; font: inherit; text-align: left; }
.pm-recheck-item .pm-auto-option-name { grid-column: 1; }
.pm-btn.pm-recheck { width: 30px; height: 30px; }
`
