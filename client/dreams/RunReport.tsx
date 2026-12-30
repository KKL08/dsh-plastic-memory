/**
 * 运行记录：每次运行一行可折叠的标题「时间 · 状态」。最近一次展开，其余收起，超过 5 次的收进「展开更早的」。
 * 标题行右侧是一行概要（改了几条记忆、整理了几个主题、几份稿等你看、几条建议），收起时也看得到。展开后依次是：梦境的结论和「查看过程」
 * （见 Investigation.tsx）→「改了哪些记忆」，一条改动一行
 * （处理矛盾、补上的内容、采纳过的稿、回看补记写下的都在这里，动了重要记忆的排最前），先露 5 行 → 主题名 → 「有 N 份稿等你看」→
 * 「建议」「看过，不用改」「没有采用的改动」→「看了哪些对话」（默认收起）
 * → 末尾「还原到这次运行之前」（这一串此刻能还原时才有）。范围有做到一半的还原时，列表上方写「上次还原没做完」和两个处理按钮。
 * - 一行写记忆名和一句白话：标签写加了、去掉了哪些（只有一侧读得到时那一侧照列标签）；时间类字段、召回档位直接写改前改后，
 *   有效期按日期写；名称、摘要、正文的改前改后收在「看改前改后」里。不放依据引文，只有按用户后来说的改掉的矛盾附上那句原话。
 * - 梦境自动整理的行不给撤销，要退回就整串还原；只有用户采纳的稿那几行（采纳过的推断补充、交给你又被采纳的）留单撤。
 *   撤销按钮能不能点只作提示，以点下时 undo 的结果为准；正在运行的那次显示、不能撤；改前快照过了保留期的不给按钮，写过期。
 * - 还原先发预览拿条数，再弹确认框（焦点在「取消」）；确认后才真的还原，做成后重取报告，这一串写「已还原 · 时刻」，
 *   这次停留里列出跳过的几条。旧版本整批撤销过的运行照旧写已整批撤销。
 * - 「展开其余 N 条」「展开更早的 N 次」之后焦点落到新露出的第一项。
 * - 模型写的理由、会话标题、记忆名按纯文本显示；不认识的种类、状态、原因走通用文案并带原文代码。
 */
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { DREAMS_RESTORE_NOTE_MAX, checkupKey, retentionDays, type DreamsRunReport, type RunBlockReason, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { useCommandRunner, type CommandRunner } from '../command/useCommandRunner.ts'
import type { Failure, Ok, UndoBlock } from '../command/protocol.ts'
import type { BorrowedSession } from '../gateway.ts'
import { formatCalendarDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { RequestBox } from '../pending/model-edit.tsx'
import { RECALL_MODES } from '../memory-types.ts'
import { Dialog } from '../ui/controls.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { focusRevealed } from '../ui/focus-return.ts'
import { DisclosureRow } from '../ui/DisclosureRow.tsx'
import { Icon } from '../ui/Icon.tsx'
import { Module } from '../ui/Module.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { dreamsCauseText } from './cause-text.ts'
import { Conclusion, Findings } from './Investigation.tsx'
import { nameOf, scopedName, sessionTitle } from './names.ts'
import { draftCount, runItems, type Proposal, type ReportLoad, type ReviewItem } from './report.ts'

/**
 * 跳过的原因组，按这个顺序排处数相同的组：真正丢掉的（类型不对、疑似密钥、回复用不了、主题满了、对话已归档）在前，下次会重做的在后，「其他」总在最后。
 * 每组给用户一句话（dreams.runs.skipped.reason.*）；原因码六十来个、散在各步骤里，逐码写句子用户读不过来。
 */
const SKIP_GROUPS = ['type', 'secret', 'unusable', 'topics-full', 'archived', 'changed', 'locked', 'gone', 'unreadable', 'quota', 'limit', 'busy', 'undone', 'checkup', 'other'] as const
type SkipGroup = (typeof SKIP_GROUPS)[number]
/**
 * 原因码归哪一组：只列各步骤真会计进处数的码（连带结果、本来没事可做的不计，见 dreams-run.ts 的 noteSkipped）；
 * 表里没有的（以后新加的、到不了的、程序问题如 unsupported）归「其他」，带原因码显示。整理索引的码见 IndexSkipCode（src/topic-ops.ts）。
 */
const SKIP_GROUP_OF: Readonly<Record<string, SkipGroup>> = {
  'unknown-type': 'type',
  'has-secret': 'secret', 'foreign-secret': 'secret',
  'unusable': 'unusable', 'draft-unusable': 'unusable', 'malformed': 'unusable', 'unknown-ref': 'unusable', 'too-long': 'unusable', 'invalid': 'unusable',
  'link-invalid': 'unusable', 'bad-query': 'unusable', 'unknown-purpose': 'unusable', 'unknown-memory': 'unusable', 'duplicate': 'unusable',
  'purpose-elsewhere': 'unusable', 'anchor-not-owned': 'unusable',
  'topic-gone': 'unusable', 'bad-name': 'unusable', 'name-taken': 'unusable', 'not-in-topic': 'unusable', 'bad-about': 'unusable',
  'topics-full': 'topics-full',
  'archived-fill-gap': 'archived',
  'basis-changed': 'changed', 'field-changed': 'changed', 'moved': 'changed', 'changed': 'changed', 'candidates-changed': 'changed',
  'locked': 'locked',
  'gone': 'gone', 'entry-changed': 'gone', 'member-gone': 'gone',
  'candidates-unreadable': 'unreadable', 'history-unreadable': 'unreadable', 'source-unreadable': 'unreadable', 'boundary-unknown': 'unreadable',
  'quota': 'quota',
  'run-limit': 'limit', 'over-limit': 'limit',
  'busy': 'busy', 'index-busy': 'busy', 'cleanup-pending': 'busy',
  'undone-before': 'undone',
}
/** 体检那一步按步骤归组：它的原因码是收尾码（如 failed），单看码会和别的步骤撞。 */
const skipGroupOf = (step: string, reason: string): SkipGroup => (step === 'checkup' ? 'checkup' : SKIP_GROUP_OF[reason] ?? 'other')

/**
 * 一组原因嵌进一句话：frame 拿这组的那句话拼出整句。「其他」的那句先给原因码占位，整句拼好后换成等宽字的原因码，几种码按列举分隔符隔开。
 */
function skipText(t: Translate, group: SkipGroup, codes: readonly string[], frame: (reason: string) => string): ReactNode {
  if (group !== 'other') return frame(t(`dreams.runs.skipped.reason.${group}`))
  return withCode(frame(t('dreams.runs.skipped.reason.other', { code: '\u0000' })), codes.join(t('dreams.effect.sep')))
}

/**
 * 最近一次运行跳过的，写在概要行下面：只有总数（旧记录）写一句；只有一种原因写成一句；多种原因收成一行「运行中跳过了 N 处」，
 * 点开按处数从多到少逐组列，「其他」最后。
 */
function SkippedNote({ skipped }: { skipped: NonNullable<DreamsRunReport['skipped']> }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const id = useId()
  const n = formatNumber(skipped.total)
  if (skipped.counts === undefined) return <p className="pm-dreams-note">{t('dreams.runs.skipped.total', { n })}</p>
  const groups = new Map<SkipGroup, { n: number; codes: string[] }>()
  for (const c of skipped.counts) {
    const group = skipGroupOf(c.step, c.reason)
    const cur = groups.get(group) ?? { n: 0, codes: [] }
    cur.n += c.n
    if (group === 'other' && !cur.codes.includes(c.reason)) cur.codes.push(c.reason)
    groups.set(group, cur)
  }
  const order = (g: SkipGroup) => SKIP_GROUPS.indexOf(g)
  const list = [...groups].sort(([ga, a], [gb, b]) => Number(ga === 'other') - Number(gb === 'other') || b.n - a.n || order(ga) - order(gb))
  if (list.length === 1) {
    const [group, { codes }] = list[0]!
    return <p className="pm-dreams-note">{skipText(t, group, codes, reason => t('dreams.runs.skipped.one', { n, reason }))}</p>
  }
  return (
    <div className="pm-dreams-sessions">
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.runs.skipped', { n })}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen
        ? (
          <ul id={id} className="pm-dreams-rows pm-dreams-session-items">
            {list.map(([group, v]) => (
              <li key={group} className="pm-dreams-row-sub">
                {skipText(t, group, v.codes, reason => t('dreams.runs.skipped.item', { n: formatNumber(v.n), reason }))}
              </li>
            ))}
          </ul>
        )
        : null}
    </div>
  )
}

/** 先列几次。 */
const SHOWN = 5
/** 一次运行的改动先露几行。 */
const SHOWN_ROWS = 5
/** 主题名先列几个。 */
const SHOWN_TOPICS = 3
/** 行里直接写的改前改后，值超过这么长截断。 */
const INLINE_MAX = 60

/** 要展开并滚到的一次运行：nonce 每次换新，同一批次再来一次也展开。给了 onLanded 的焦点也落到它的标题行上，落定后调一次。 */
export interface RunFocus { entryId: string; nonce: number; onLanded?: () => void }

interface RunListProps {
  scope: PageScope
  session: BorrowedSession
  /** 打开梦境会话的出口从这里取。 */
  nav: NavStore
  load: ReportLoad
  /** 这个范围的梦境关着（有记录时上方写一句）。 */
  isOff: boolean
  focus?: RunFocus | undefined
  now: number
  /** 自己的命令做成后（或报告已落后）重取报告。 */
  onChanged: () => void
  /** 点了「有 N 份稿等你看」：调用方带用户到梦境稿所在的那一档。 */
  onShowDrafts: () => void
  /** 在梦境会话里显示时是那场会话的 id：不出打开它自己的入口。 */
  currentSessionId?: string | undefined
}

/** 记忆页的运行记录：小标题带次数，下面是列表。headingRef 是小标题（从别处跳过来时焦点落在它上面）。 */
export function RunReport({ headingRef, ...props }: RunListProps & { headingRef?: Ref<HTMLHeadingElement> }) {
  const t = useT()
  const count = props.load.kind === 'ready' ? runItems(props.load.report.runs).length : 0
  return (
    <Module title={t('dreams.runs.title')} count={count > 0 ? formatNumber(count) : undefined} headingRef={headingRef}>
      <RunList {...props} />
    </Module>
  )
}

/** 运行记录的列表，不带小标题。 */
export function RunList({ scope, session, nav, load, isOff, focus, now, onChanged, onShowDrafts, currentSessionId }: RunListProps) {
  const t = useT()
  const runner = useCommandRunner(session)
  const [isMore, setMore] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const isRevealingRun = useRef(false)
  useLayoutEffect(() => {
    if (!isRevealingRun.current) return
    isRevealingRun.current = false
    focusRevealed(root.current?.querySelectorAll<HTMLElement>('.pm-dreams-run-item')[SHOWN])
  })
  // 同一串的几次合成一项（见 runItems）
  const list = runItems(load.kind === 'ready' ? load.report.runs : [])
  // 要滚到的那次排在收着的部分：先把列表展开
  const isFocusHidden = !isMore && focus !== undefined && list.slice(SHOWN).some(i => i.entryIds.includes(focus.entryId))
  if (isFocusHidden) setMore(true)
  const shown = isMore ? list : list.slice(0, SHOWN)

  let body: ReactNode
  if (load.kind === 'loading') body = <p className="pm-tab-message" role="status">{t('dreams.runs.loading')}</p>
  else if (load.kind !== 'ready') body = <p className="pm-tab-message" role="status">{t('dreams.runs.unreadable')}</p>
  else {
    // 改前版本过期：按这份报告读到时的保留期写
    const days = retentionDays(load.report.retentionMs)
    // 有正在做或做到一半的还原、撤回的范围：做完、处理完之前不能再还原，这个范围的运行都不出入口
    const running = load.report.runningRestores ?? []
    const interrupted = load.report.interruptedRestores ?? []
    const undoing = load.report.interruptedUndos ?? []
    const blocked = new Set([...running, ...interrupted, ...undoing].map(r => checkupKey(r.scope)))
    // 撤回挂在所选那一串上；那一串不在记录里了（批次条目先到期）就单独一块
    const undos = load.report.restoreUndos ?? []
    const undoOf = (run: DreamsRunReport) => undos.find(u => u.chain === run.chain && checkupKey(u.scope) === checkupKey(run.scope))
    const shownChains = new Set(list.flatMap(({ run }) => (run.chain === undefined ? [] : [`${checkupKey(run.scope)}|${run.chain}`])))
    const loose = undos.filter(u => !shownChains.has(`${checkupKey(u.scope)}|${u.chain}`))
    body = (
      <>
        {/* 正在做的、做到一半的还原排在最前：做完、处理完之前这个范围不能再还原，梦境也不运行 */}
        {running.map(r => (
          <p key={checkupKey(r.scope)} className="pm-dreams-note" role="status">
            {t(RUNNING_RESTORE_KEYS[r.doing])}
            {scope.kind === 'all' ? <Chip variant="neutral">{scopeLabel(r.scope, t)}</Chip> : null}
          </p>
        ))}
        {interrupted.map(r => (
          <InterruptedRestore key={checkupKey(r.scope)} scope={r.scope} startedAt={r.startedAt} isScopeShown={scope.kind === 'all'} runner={runner} now={now} onChanged={onChanged} />
        ))}
        {undoing.map(r => (
          <InterruptedUndo key={checkupKey(r.scope)} scope={r.scope} startedAt={r.startedAt} isScopeShown={scope.kind === 'all'} runner={runner} now={now} onChanged={onChanged} />
        ))}
        {loose.map(u => (
          <LooseRestoreUndo key={checkupKey(u.scope)} undo={u} isScopeShown={scope.kind === 'all'} runner={runner} now={now} onChanged={onChanged} />
        ))}
        {!load.report.isComplete ? <p className="pm-dreams-note">{t('dreams.runs.partial')}</p> : null}
        {isOff && list.length > 0 ? <p className="pm-dreams-note">{t('dreams.runs.offNote')}</p> : null}
        {list.length === 0
          ? (load.report.isComplete ? <p className="pm-tab-message">{t('dreams.runs.empty')}</p> : null)
          : (
            <ul className="pm-dreams-runs">
              {shown.map(({ run: r, entryIds, entryOf }, i) => (
                <Run
                  key={r.entryId}
                  run={r}
                  isRestorable={r.isRestorable === true && !blocked.has(checkupKey(r.scope))}
                  undo={undoOf(r)}
                  entryOf={entryOf}
                  scope={scope}
                  nav={nav}
                  isFirst={i === 0}
                  runner={runner}
                  retentionDays={days}
                  focus={focus !== undefined && entryIds.includes(focus.entryId) ? focus : undefined}
                  now={now}
                  onChanged={onChanged}
                  onShowDrafts={onShowDrafts}
                  currentSessionId={currentSessionId}
                />
              ))}
            </ul>
          )}
        {!isMore && list.length > SHOWN
          ? <button type="button" className="pm-link pm-dreams-more" onClick={() => { isRevealingRun.current = true; setMore(true) }}>{t('dreams.runs.more', { n: formatNumber(list.length - SHOWN) })}</button>
          : null}
      </>
    )
  }
  return <div ref={root} className="pm-dreams-runs-block">{body}</div>
}

/** 正在做的还原、回到还原前、撤回（报告里范围被认领着的那几样）各写哪一句。 */
const RUNNING_RESTORE_KEYS = { restore: 'dreams.restore.running', rollback: 'dreams.restore.rollback.running', undo: 'dreams.restore.undo.running' } as const satisfies Record<string, LocaleKey>

/**
 * 还原、处理做到一半的还原没做成时的说法：正忙换成本地说法；这一串此刻不能还原（或那次还原已经处理过）换成本地说法并重取报告；
 * 读不全等其余失败照服务端原话写。
 */
const restoreFailure = (staleKey: LocaleKey, onChanged: () => void) => (failure: Failure): boolean | Failure => {
  if (failure.code === 'busy') return { kind: 'failed', code: 'busy', detail: 'dreams.restore.busy', isLocalized: true }
  if (failure.code !== 'stale') return false
  onChanged()
  return { kind: 'failed', code: 'stale', detail: staleKey, isLocalized: true }
}

/**
 * 「上次还原没做完」：一个范围一块，写什么时候开始的；「继续还原」按还原记录接着做，「回到还原前」把清单里的记忆放回还原前的样子。
 * 两个按钮是同一个决定的两种答案，同一种样式。执行中写正在做哪一个，按钮都不可用。做成后重取报告，这一块随之消失。
 */
function InterruptedRestore({ scope, startedAt, isScopeShown, runner, now, onChanged }: {
  scope: Scope
  startedAt: number
  /** 「全部」里写是哪个范围。 */
  isScopeShown: boolean
  runner: CommandRunner
  now: number
  onChanged: () => void
}) {
  const t = useT()
  const titleId = useId()
  const key = `resume|${checkupKey(scope)}`
  // 点的是哪一个：执行中按它写正在做什么
  const [chosen, setChosen] = useState<'continue' | 'rollback'>('continue')
  const resume = (choice: 'continue' | 'rollback') => {
    setChosen(choice)
    runner.run(key, { cmd: 'resume-dreams-restore', scope, choice }, { onOk: () => { onChanged() }, onFailed: restoreFailure('dreams.restore.resume.stale', onChanged) })
  }
  return (
    <div className="pm-dreams-interrupted" role="group" aria-labelledby={titleId}>
      <p id={titleId} className="pm-dreams-interrupted-title">
        <StatusMarker kind="pending" />
        {t('dreams.restore.interrupted')}
        {isScopeShown ? <Chip variant="neutral">{scopeLabel(scope, t)}</Chip> : null}
      </p>
      <p className="pm-dreams-note">{t('dreams.restore.interrupted.desc', { time: formatDayTime(startedAt, now, t) })}</p>
      {runner.stateOf(key).kind === 'busy' ? <p className="pm-dreams-note" role="status">{t(chosen === 'continue' ? 'dreams.restore.running' : 'dreams.restore.rollback.running')}</p> : null}
      <div className="pm-dreams-interrupted-actions">
        <Button size="sm" unavailable={runner.unavailable(key)} onClick={() => { resume('continue') }}>{t('dreams.restore.continue')}</Button>
        <Button size="sm" unavailable={runner.unavailable(key)} onClick={() => { resume('rollback') }}>{t('dreams.restore.rollback')}</Button>
      </div>
      <CommandFeedback runner={runner} id={key} />
    </div>
  )
}

/** 「上次撤回没做完」：一个范围一块，写撤回什么时候开始的；只有「继续撤回」，按还原记录接着撤回，执行中写正在撤回。做成后重取报告，这一块随之消失。 */
function InterruptedUndo({ scope, startedAt, isScopeShown, runner, now, onChanged }: {
  scope: Scope
  startedAt: number
  /** 「全部」里写是哪个范围。 */
  isScopeShown: boolean
  runner: CommandRunner
  now: number
  onChanged: () => void
}) {
  const t = useT()
  const titleId = useId()
  const key = `undo-resume|${checkupKey(scope)}`
  const resume = () => {
    runner.run(key, { cmd: 'undo-dreams-restore', scope }, { onOk: () => { onChanged() }, onFailed: restoreFailure('dreams.restore.undo.resume.stale', onChanged) })
  }
  return (
    <div className="pm-dreams-interrupted" role="group" aria-labelledby={titleId}>
      <p id={titleId} className="pm-dreams-interrupted-title">
        <StatusMarker kind="pending" />
        {t('dreams.restore.undo.interrupted')}
        {isScopeShown ? <Chip variant="neutral">{scopeLabel(scope, t)}</Chip> : null}
      </p>
      <p className="pm-dreams-note">{t('dreams.restore.undo.interrupted.desc', { time: formatDayTime(startedAt, now, t) })}</p>
      {runner.stateOf(key).kind === 'busy' ? <p className="pm-dreams-note" role="status">{t('dreams.restore.undo.running')}</p> : null}
      <div className="pm-dreams-interrupted-actions">
        <Button size="sm" unavailable={runner.unavailable(key)} onClick={resume}>{t('dreams.restore.undo.continue')}</Button>
      </div>
      <CommandFeedback runner={runner} id={key} />
    </div>
  )
}

type RestoreUndoEntry = NonNullable<Extract<ReportLoad, { kind: 'ready' }>['report']['restoreUndos']>[number]

/**
 * 「撤回这次还原」：还原之后梦境又开始过新的一串时只写一句说明；否则先预览拿条数开确认框，确认后才撤回。
 * 撤回做成后重取报告，「已还原」和这一块随之消失。
 */
function RestoreUndoControl({ undo, runner, onChanged }: { undo: RestoreUndoEntry; runner: CommandRunner; onChanged: () => void }) {
  const t = useT()
  const [counts, setCounts] = useState<NonNullable<Ok['dreamsRestoreUndo']>>()
  const root = useRef<HTMLDivElement>(null)
  const scope = undo.scope
  const previewKey = `undo-restore-preview|${checkupKey(scope)}`
  const key = `undo-restore|${checkupKey(scope)}`
  if (undo.isSuperseded === true) return <p className="pm-dreams-note">{t('dreams.restore.undo.superseded')}</p>
  const open = () => {
    runner.run(previewKey, { cmd: 'undo-dreams-restore', scope, preview: true }, {
      onOk: (r) => { setCounts(r.dreamsRestoreUndo) },
      onFailed: restoreFailure('dreams.restore.undo.stale', onChanged),
    })
  }
  const confirm = () => {
    // 焦点先回到入口再关框：入口随重取消失时，焦点就近落在这一串里（keepFocusInPlace）
    root.current?.querySelector<HTMLButtonElement>('.pm-dreams-restore-undo')?.focus()
    setCounts(undefined)
    // 带上确认框看到的是哪一次还原：期间别处又还原过一次时，后端回 stale，不去撤那一次
    runner.run(key, { cmd: 'undo-dreams-restore', scope, restoredAt: undo.restoredAt }, { onOk: () => { onChanged() }, onFailed: restoreFailure('dreams.restore.undo.stale', onChanged) })
  }
  return (
    <div ref={root} className="pm-dreams-undo-restore">
      <div className="pm-dreams-restore-tail">
        {runner.stateOf(key).kind === 'busy' ? <p className="pm-dreams-note" role="status">{t('dreams.restore.undo.running')}</p> : null}
        <Button size="sm" className="pm-dreams-restore-undo" unavailable={runner.unavailable(previewKey) ?? runner.unavailable(key)} onClick={open}>
          {t('dreams.restore.undo')}
        </Button>
      </div>
      <CommandFeedback runner={runner} id={previewKey} />
      <CommandFeedback runner={runner} id={key} />
      {counts !== undefined ? <UndoRestoreDialog counts={counts} onCancel={() => { setCounts(undefined) }} onConfirm={confirm} /> : null}
    </div>
  )
}

/** 撤回的确认框：还原动过的几条回到还原之前、还原之后新存的不受影响；之后又改过的接在后面。焦点先在「取消」。 */
function UndoRestoreDialog({ counts, onCancel, onConfirm }: { counts: NonNullable<Ok['dreamsRestoreUndo']>; onCancel: () => void; onConfirm: () => void }) {
  const t = useT()
  const { restored: n, changedAfter: k, historyOnly: h = 0 } = counts
  const effect = t(n === 1 ? 'dreams.restore.undo.effect.one' : 'dreams.restore.undo.effect', { n: formatNumber(n) })
  return (
    <Dialog
      title={t('dreams.restore.undo')}
      badge={<Chip variant="neutral">{t('dreams.restore.beta')}</Chip>}
      closeLabel={t('dreams.restore.close')}
      onClose={onCancel}
      footer={(
        <>
          <Button data-autofocus onClick={onCancel}>{t('dreams.restore.cancel')}</Button>
          <Button variant="danger" onClick={onConfirm}>{t('dreams.restore.undo.confirm')}</Button>
        </>
      )}
    >
      <div className="pm-restore-text">
        {n > 0 || h === 0 ? <p>{k > 0 ? t('conflict.twoSentences', { first: effect, second: t(k === 1 ? 'dreams.restore.undo.changedAfter.one' : 'dreams.restore.undo.changedAfter', { k: formatNumber(k) }) }) : effect}</p> : null}
        {h > 0 ? <p>{t(h === 1 ? 'dreams.restore.undo.historyOnly.one' : 'dreams.restore.undo.historyOnly', { n: formatNumber(h) })}</p> : null}
      </div>
    </Dialog>
  )
}

/** 所选那一串已不在运行记录里（批次条目先到期）时的撤回：单独一块，写什么时候还原的。 */
function LooseRestoreUndo({ undo, isScopeShown, runner, now, onChanged }: {
  undo: RestoreUndoEntry
  isScopeShown: boolean
  runner: CommandRunner
  now: number
  onChanged: () => void
}) {
  const t = useT()
  const titleId = useId()
  return (
    <div className="pm-dreams-interrupted pm-dreams-loose-undo" role="group" aria-labelledby={titleId}>
      <p id={titleId} className="pm-dreams-interrupted-title">
        {t('dreams.restore.undo.loose', { time: formatDayTime(undo.restoredAt, now, t) })}
        {isScopeShown ? <Chip variant="neutral">{scopeLabel(undo.scope, t)}</Chip> : null}
      </p>
      <RestoreUndoControl undo={undo} runner={runner} onChanged={onChanged} />
    </div>
  )
}

/**
 * 一次运行动到了几条记忆：直接做了的（成组的数组里每条回执的记忆）、撤过的、处理矛盾实际改到的、补上的、采纳过的稿、回看补记写下的，按记忆去重。
 * 运行记录里这次的概要和梦境页概览卡的「整理了 N 条」都按它数。
 */
export function changedMemoryCount(run: DreamsRunReport): number {
  const withId = (list: ReadonlyArray<{ memoryId?: string | undefined }>) => list.flatMap(x => (x.memoryId === undefined ? [] : [x.memoryId]))
  return new Set([
    ...run.changes.flatMap(c => [c.memoryId, ...(c.details ?? []).map(d => d.memoryId)]),
    ...(run.undoneChanges ?? []).map(u => u.memoryId),
    ...run.results.flatMap(r => r.targets ?? []),
    ...withId(run.drill?.filled ?? []),
    ...withId((run.drill?.proposals ?? []).filter(p => p.receiptOp !== undefined)),
    ...withId((run.review?.items ?? []).filter(i => i.receiptOp !== undefined)),
  ]).size
}

const STOP_REASONS: Record<string, LocaleKey> = {
  'yielded': 'dreams.runs.stop.yielded',
  'failed': 'dreams.runs.stop.failed',
  'lost': 'dreams.runs.stop.lost',
  'model-unavailable': 'dreams.runs.stop.modelUnavailable',
}

/** 标题行的状态：已还原写还原的时刻；旧版本整批撤销过的照旧写已整批撤销。 */
function stateText(t: Translate, run: DreamsRunReport, now: number): string {
  switch (run.state) {
    case 'restored': return t('dreams.runs.state.restored', { time: formatDayTime(run.restoredAt!, now, t) })
    case 'undone': return t('dreams.runs.state.undone')
    case 'running': return t('dreams.runs.state.running')
    case 'finished': return t('dreams.runs.state.finished')
    case 'partial': {
      // 认不出的停止原因写通用说明，带上原文代码；记下了具体原因的括在后面
      const known = STOP_REASONS[run.stopReason ?? '']
      const reason = known !== undefined ? t(known)
        : run.stopReason === undefined ? t('dreams.runs.stop.other') : t('dreams.runs.stop.otherCode', { code: run.stopReason })
      const withCause = run.stopCause === undefined ? reason : t('dreams.runs.stop.withCause', { reason, cause: dreamsCauseText(run.stopCause, t) })
      return t('dreams.runs.state.partial', { reason: withCause })
    }
    default: return t('dreams.runs.state.unknown')
  }
}

type Change = DreamsRunReport['changes'][number]
/** 徽标和后果句要看的部分：直接做了的和撤过的项（没有撤销资格、没有改前改后）都有。 */
type ChangeShape = Pick<Change, 'kind' | 'group' | 'ops' | 'details'>
type Detail = NonNullable<Change['details']>[number]
type Filled = NonNullable<DreamsRunReport['drill']>['filled'][number]

/** 认得的改动种类：徽标和后果句都按它取文案。 */
const CHANGE_KINDS = ['create', 'edit', 'forget', 'keep', 'corroborate', 'set-validity', 'set-recall', 'link'] as const
/** 改前改后要展开看的字段（可能很长）；其余字段直接写在行里。 */
const FOLD_FIELDS: readonly string[] = ['name', 'summary', 'content']
/** 写得出改了什么字段的种类；其余种类只写一句后果。 */
const FIELD_KINDS: readonly string[] = ['edit', 'set-validity', 'set-recall']

/** 「只改了标签」：这条改动的 details 字段集合只有 tags。 */
const isTagsOnly = (change: ChangeShape) => {
  const fields = new Set(change.details?.flatMap(d => d.fields) ?? [])
  return fields.size === 1 && fields.has('tags')
}

/** 徽标按实际动作写：成组的写合并；只改了标签写已改标签；不认识的种类写已改动。 */
function changeChip(t: Translate, change: ChangeShape): string {
  if (change.group !== undefined) return t('dreams.change.group')
  if (change.kind === 'edit' && isTagsOnly(change)) return t('dreams.change.tags')
  return (CHANGE_KINDS as readonly string[]).includes(change.kind) ? t(`dreams.change.${change.kind as (typeof CHANGE_KINDS)[number]}`) : t('dreams.change.other')
}

/** 一段文案里嵌一段原文代码（等宽字）：文案用 {code} 占位。 */
function withCode(text: string, code: string): ReactNode {
  const [before, after] = text.split('\u0000')
  return <>{before}<code className="pm-dreams-code">{code}</code>{after}</>
}

/** 清单里的一行：头（徽标和名字，或一整句）、下面的白话句、可展开的改前改后、撤销位（只有采纳稿的行有）。 */
type Row = {
  key: string
  head: ReactNode
  lines: readonly ReactNode[]
  details: readonly Detail[]
  undo: ReactNode
  isImportant: boolean
  /** 单撤的反馈画在这一行下面；没有撤销的行没有。 */
  feedbackId: string | undefined
}

/** 还原的条数（预览和真的还原回的是同一份，和实际写回取自同一份清单）。 */
type RestoreOutcome = NonNullable<Ok['dreamsRestore']>

function Run({ run, isRestorable, undo, entryOf, scope, nav, isFirst, runner, retentionDays, focus, now, onChanged, onShowDrafts, currentSessionId }: {
  /** 这一项的报告（一串合成的，见 runItems）。 */
  run: DreamsRunReport
  /** 出不出「还原到这次运行之前」：这一串此刻能还原，且这个范围没有做到一半的还原。 */
  isRestorable: boolean
  /** 这一串是上一次还原所选的那一串时，「撤回这次还原」。 */
  undo: RestoreUndoEntry | undefined
  /** 回执所在的批次条目：采纳稿的单撤按它发。 */
  entryOf: (op: string) => string
  scope: PageScope
  nav: NavStore
  isFirst: boolean
  runner: CommandRunner
  retentionDays: number
  focus: RunFocus | undefined
  now: number
  onChanged: () => void
  onShowDrafts: () => void
  currentSessionId: string | undefined
}) {
  const t = useT()
  const [isOpen, setOpen] = useState(isFirst)
  const [isAllRows, setAllRows] = useState(false)
  // 还原预览拿到的条数（完整还原的选中时才单独预览）：有就开着确认框；openId 认这是第几次打开的框，完整还原的条数只挂到算它的那一次上
  const [preview, setPreview] = useState<{ counts: RestoreOutcome; openId: number; full?: RestoreOutcome | undefined }>()
  const dialogOpens = useRef(0)
  // 这次停留里还原做成时跳过的几条：重取后的报告不带，按命令结果列
  const [skipped, setSkipped] = useState<RestoreOutcome['skippedItems']>()
  // 这次停留里单撤做成的：重取前这一行先写已撤销
  const [undoneKeys, setUndoneKeys] = useState<ReadonlySet<string>>(new Set())
  const claimed = useRef(new Set<string>())
  const root = useRef<HTMLLIElement>(null)
  const bodyId = useId()
  const isRevealingRow = useRef(false)
  useLayoutEffect(() => {
    if (!isRevealingRow.current) return
    isRevealingRow.current = false
    focusRevealed(root.current?.querySelectorAll<HTMLElement>('.pm-dreams-rows > .pm-dreams-row')[SHOWN_ROWS])
  })
  // 要滚到的是这一次：展开、滚进视野（折起过也重新展开）
  const focusNonce = focus?.nonce
  const onLanded = focus?.onLanded
  useEffect(() => {
    if (focusNonce === undefined) return
    setOpen(true)
    root.current?.scrollIntoView?.({ block: 'start' })
    if (onLanded === undefined) return
    root.current?.querySelector<HTMLElement>('.pm-dreams-run-toggle')?.focus({ preventScroll: true })
    onLanded()
  }, [focusNonce, onLanded])
  // 旧版本整批撤销过的运行：一条回执都不剩，各行不再挂撤销
  const isUndone = run.state === 'undone'
  const isRunning = run.state === 'running'
  const review = run.review
  const filled = run.drill?.filled ?? []
  const previewKey = `restore-preview|${run.entryId}`
  const fullPreviewKey = `restore-preview-full|${run.entryId}|${preview?.openId ?? 0}`
  const restoreKey = `restore|${run.entryId}`

  const undoOne = (key: string, op: string, memoryId: string | undefined) => {
    runner.run(key, { cmd: 'undo', decisionId: entryOf(op), op }, {
      onOk: () => { setUndoneKeys(prev => new Set(prev).add(key)); onChanged() },
      onFailed: (failure) => failure.code === 'stale'
        // 点名挡住的那条：成组的可能挡在组里另一条上（合并组被并进去的那条），服务端回的 undoBlock 指得准
        ? { kind: 'failed', code: 'stale', detail: staleText(t, failure.undoBlock, nameOf(t, run, failure.undoBlock?.memoryId ?? memoryId)), isLocalized: false }
        : failure.code === 'busy' ? { kind: 'failed', code: 'busy', detail: 'dreams.runs.undo.busy', isLocalized: true } : false,
    })
  }
  // 还原：先预览拿条数开确认框，确认后才真的还原
  const openRestore = () => {
    runner.run(previewKey, { cmd: 'restore-dreams-run', scope: run.scope, chain: run.chain!, preview: true }, {
      onOk: (r) => { if (r.dreamsRestore !== undefined) setPreview({ counts: r.dreamsRestore, openId: ++dialogOpens.current }) },
      onFailed: restoreFailure('dreams.restore.stale', onChanged),
    })
  }
  // 选中完整还原：它的条数要逐条比历史版本，这时才单独预览（已经拿到的不再取）
  const countFull = () => {
    if (preview === undefined || preview.full !== undefined || runner.stateOf(fullPreviewKey).kind === 'busy') return
    const { openId } = preview
    runner.run(fullPreviewKey, { cmd: 'restore-dreams-run', scope: run.scope, chain: run.chain!, preview: true, option: 'full' }, {
      onOk: (r) => { const full = r.dreamsRestoreFull; if (full !== undefined) setPreview(p => (p?.openId === openId ? { ...p, full } : p)) },
      onFailed: restoreFailure('dreams.restore.stale', onChanged),
    })
  }
  const restore = (option: RestoreChoice, note: string) => {
    // 焦点先回到入口再关框：入口随重取消失时，焦点就近落在这一串里（keepFocusInPlace）
    root.current?.querySelector<HTMLButtonElement>('.pm-dreams-restore')?.focus()
    setPreview(undefined)
    const trimmed = note.trim()
    runner.run(restoreKey, { cmd: 'restore-dreams-run', scope: run.scope, chain: run.chain!, ...(option === 'full' ? { option } : {}), ...(trimmed !== '' ? { note: trimmed } : {}) }, {
      onOk: (r) => { setSkipped(r.dreamsRestore?.skippedItems); onChanged() },
      onFailed: restoreFailure('dreams.restore.stale', onChanged),
    })
  }
  const doneChip = <Chip variant="result">{t('dreams.runs.undone')}</Chip>
  const expiredNote = <span className="pm-dreams-row-note">{t('dreams.runs.expired', { n: formatNumber(retentionDays) })}</span>
  const changedHint = (blockReason: RunBlockReason | undefined) =>
    (blockReason === 'changed' ? t('dreams.runs.changed') : blockReason === 'deleted' ? t('dreams.runs.deleted') : undefined)
  /**
   * 采纳稿那一行的撤销位：报告说回执已撤的写已撤销；有成员已彻底删除的组写明撤不了（整批撤销过也照旧写）；整批撤销过的其余不写（标题已写）；
   * 这次停留里撤成了写已撤销，过了保留期写过期，之后又改过、在最近删除里的按钮灰着，否则给按钮。
   */
  const adoptedUndo = (isRowUndone: boolean, op: string | undefined, memoryId: string | undefined, blockReason: RunBlockReason | undefined): ReactNode => {
    if (isRowUndone) return isUndone ? null : doneChip
    if (op === undefined) return null
    if (blockReason === 'member-deleted') return <span className="pm-dreams-row-note">{t('dreams.runs.memberDeleted')}</span>
    if (isUndone) return null
    const key = opKey(run.entryId, op)
    if (undoneKeys.has(key)) return doneChip
    if (blockReason === 'expired') return expiredNote
    return (
      <Button variant="ghost" size="sm" unavailable={isRunning ? t('dreams.runs.runningHint') : changedHint(blockReason) ?? runner.unavailable(key)} onClick={() => { undoOne(key, op, memoryId) }}>
        {t('dreams.runs.undo')}
      </Button>
    )
  }

  // 补上的、采纳的稿、回看补记写下的各自成一行；同一回执的改动并进那一行（带它的改前改后），不再单列
  const receiptItems = (review?.items ?? []).filter(i => i.receiptOp !== undefined)
  const adopted = (run.drill?.proposals ?? []).filter(p => p.receiptOp !== undefined)
  // 这次停留里被这几种行认领过的回执 op：撤完后报告里没了回执，也不再当成一条单独的改动列出来
  for (const op of [...receiptItems.map(i => i.receiptOp!), ...filled.flatMap(f => (f.receiptOp === undefined ? [] : [f.receiptOp])), ...adopted.map(p => p.receiptOp!)]) claimed.current.add(op)
  const detailsOf = (op: string | undefined) => (op === undefined ? [] : run.changes.find(c => (c.ops ?? [c.op]).includes(op) && c.kind === 'edit')?.details ?? [])
  const importantChip = <Chip variant="neutral">{t('dreams.result.important')}</Chip>
  const receiptRow = (key: string, op: string | undefined, head: ReactNode, lines: readonly ReactNode[], details: readonly Detail[], undo: ReactNode, isImportant = false): Row => ({
    key, head: <>{isImportant ? importantChip : null}<span className="pm-dreams-row-text">{head}</span></>, lines, details, undo, isImportant,
    feedbackId: undo === null || op === undefined ? undefined : opKey(run.entryId, op),
  })
  const rows: Row[] = [
    ...run.changes.filter(c => !(c.ops ?? [c.op]).some(op => claimed.current.has(op))).map((c): Row => ({
      key: `c|${c.op}`,
      head: (
        <>
          {c.isImportant === true ? importantChip : null}
          <Chip variant="result">{changeChip(t, c)}</Chip>
          <span className="pm-dreams-row-text">{t('dreams.quoted', { text: run.names[c.memoryId] ?? t('dreams.runs.gone') })}</span>
        </>
      ),
      lines: changeLines(t, c, now), details: c.kind === 'edit' ? foldDetails(c.details ?? []) : [],
      undo: null, feedbackId: undefined, isImportant: c.isImportant === true,
    })),
    ...run.results.map((r): Row => ({
      key: `group|${run.entryId}|${r.group}`,
      head: (
        <>
          {r.isImportant === true ? importantChip : null}
          <span className="pm-dreams-row-text">{t(r.isLaterSaid === true ? 'dreams.result.laterSaid' : resultKey(r.change), { newer: nameOf(t, run, r.newer), older: nameOf(t, run, r.older) })}</span>
        </>
      ),
      lines: [
        ...(r.isLaterSaid === true ? r.excerpts.filter(e => e.speaker === 'user').map(e => t('dreams.result.saidLater', { text: e.text })) : []),
        <span key="reason" className="pm-dreams-oneline" title={r.reason}>{r.reason}</span>,
        // 有上限的时刻就按界面语言拼句；旧报告只有服务端存的整句，照原样显示
        ...(r.olderBoundAt !== undefined ? [t('dreams.result.olderBound', { date: formatCalendarDay(r.olderBoundAt, now, t) })]
          : r.olderBoundNote !== undefined ? [r.olderBoundNote] : []),
      ],
      details: foldDetails((r.details ?? []).filter(d => d.kind === 'edit')),
      undo: null, feedbackId: undefined, isImportant: r.isImportant === true,
    })),
    ...filled.map(f => receiptRow(`f|${f.opId}`, f.receiptOp, filledText(t, run, f), [], foldDetails(detailsOf(f.receiptOp)), null, f.isImportant)),
    ...adopted.map(p => receiptRow(
      `p|${p.receiptOp!}`, p.receiptOp, filledText(t, run, p), [], foldDetails(detailsOf(p.receiptOp)),
      adoptedUndo(p.isUndone === true, p.receiptOp, p.memoryId, p.blockReason), p.isImportant,
    )),
    ...receiptItems.map(item => receiptRow(
      `r|${item.id}`, item.receiptOp, reviewItemText(t, run, item),
      item.action === 'handed' && item.draftState !== 'open' ? [handedState(t, item)] : [], foldDetails(detailsOf(item.receiptOp)),
      // 只有交给你又被采纳的稿能单撤；采纳后又撤的状态行已写，不再挂已撤销
      item.action === 'handed' && item.draftState === 'adopted' && item.isUndone !== true ? adoptedUndo(false, item.receiptOp, item.memoryId, item.blockReason) : null,
      item.isImportant,
    )),
  ].sort((a, b) => Number(b.isImportant) - Number(a.isImportant))
  const shownRows = isAllRows ? rows : rows.slice(0, SHOWN_ROWS)

  const topics = run.indexTopics ?? []
  const drafts = draftCount(run)
  const suggestions = run.suggestions?.length ?? 0
  const changedMemories = changedMemoryCount(run)
  const summary = [
    // 整批撤销过的运行：改动都撤了，写撤销了几条，不写改了几条（读起来像改动还在）
    changedMemories > 0 ? t(isUndone ? 'dreams.runs.summary.undoneChanges' : 'dreams.runs.summary.changes', { n: formatNumber(changedMemories) }) : '',
    topics.length > 0 ? t('dreams.runs.summary.topics', { n: formatNumber(topics.length) }) : run.indexOps > 0 ? t('dreams.index.line', { n: formatNumber(run.indexOps) }) : '',
    drafts > 0 ? t('dreams.runs.summary.drafts', { n: formatNumber(drafts) }) : '',
    suggestions > 0 ? t('dreams.runs.summary.suggestions', { n: formatNumber(suggestions) }) : '',
  ].filter(s => s !== '')

  return (
    <li ref={root} className="pm-dreams-run-item">
      <div className="pm-dreams-run-head">
        <DisclosureRow variant="inline" className="pm-dreams-run-toggle" isOpen={isOpen} controls={bodyId} onToggle={() => { setOpen(!isOpen) }}>
          {t('dreams.runs.head', { time: formatDayTime(run.at, now, t), state: stateText(t, run, now) })}
          {scope.kind === 'all' ? <Chip variant="neutral">{scopeLabel(run.scope, t)}</Chip> : null}
          {/* 一行概要放在标题行右侧：收起时也看得到这次做了多少 */}
          <span className="pm-dreams-run-summary">{summary.length > 0 ? summary.join(t('dreams.runs.summary.sep')) : t('dreams.runs.nothing')}</span>
        </DisclosureRow>
      </div>
      {isOpen
        ? (
          <div id={bodyId} className="pm-dreams-run-body">
            {run.investigation !== undefined ? <Conclusion investigation={run.investigation} nav={nav} currentSessionId={currentSessionId} /> : null}
            {run.restoreNote !== undefined ? <p className="pm-dreams-note">{t('dreams.runs.restoreNote', { note: run.restoreNote })}</p> : null}
            {run.skipped !== undefined ? <SkippedNote skipped={run.skipped} /> : null}
            {isUndone && review?.items.some(i => i.action === 'handed') ? <p className="pm-dreams-row-sub">{t('dreams.runs.undoAll.undoneReview')}</p> : null}
            {rows.length > 0
              ? (
                <ul className="pm-dreams-rows" aria-label={t('dreams.runs.changes')}>
                  {shownRows.map(row => (
                    <li key={row.key} className="pm-dreams-row">
                      <div className="pm-dreams-row-main">
                        {row.head}
                        {row.undo}
                      </div>
                      {row.lines.map((line, i) => <p key={i} className="pm-dreams-row-sub">{line}</p>)}
                      {row.details.length > 0 ? <ChangeDetails details={row.details} /> : null}
                      {row.feedbackId === undefined ? null : <CommandFeedback runner={runner} id={row.feedbackId} />}
                    </li>
                  ))}
                </ul>
              )
              : null}
            {!isAllRows && rows.length > SHOWN_ROWS
              ? <button type="button" className="pm-link pm-dreams-more" onClick={() => { isRevealingRow.current = true; setAllRows(true) }}>{t('dreams.runs.moreRows', { n: formatNumber(rows.length - SHOWN_ROWS) })}</button>
              : null}
            {topics.length > 0 ? <p className="pm-dreams-row-sub">{topicsText(t, topics)}</p> : null}
            {drafts > 0
              ? <button type="button" className="pm-link pm-dreams-more" onClick={onShowDrafts}>{t(drafts === 1 ? 'dreams.runs.drafts.one' : 'dreams.runs.drafts', { n: formatNumber(drafts) })}</button>
              : null}
            <Findings run={run} />
            {review !== undefined && (review.sessions.length > 0 || review.unavailable !== undefined) ? <Sessions run={run} receipts={new Set(receiptItems.map(i => i.id))} /> : null}
            {/* 还原在展开后的末尾：看完这次做了什么再决定 */}
            {isRestorable
              ? (
                <div className="pm-dreams-restore-tail">
                  {runner.stateOf(restoreKey).kind === 'busy' ? <p className="pm-dreams-note" role="status">{t('dreams.restore.running')}</p> : null}
                  <Button size="sm" className="pm-dreams-restore" unavailable={runner.unavailable(previewKey) ?? runner.unavailable(restoreKey)} onClick={openRestore}>
                    {t('dreams.restore.title')}
                  </Button>
                </div>
              )
              : null}
            {undo !== undefined ? <RestoreUndoControl undo={undo} runner={runner} onChanged={onChanged} /> : null}
            {skipped !== undefined && skipped.length > 0 ? <RestoreSkipped run={run} items={skipped} /> : null}
            <CommandFeedback runner={runner} id={previewKey} />
            <CommandFeedback runner={runner} id={restoreKey} />
          </div>
        )
        : null}
      {preview !== undefined
        ? (
          <RestoreDialog
            counts={preview.counts} isFullOffered={run.scope.kind === 'workspace'} full={preview.full}
            isCountingFull={runner.stateOf(fullPreviewKey).kind === 'busy'} onChooseFull={countFull}
            onCancel={() => { runner.cancel(fullPreviewKey); setPreview(undefined) }} onConfirm={restore}
          />
        )
        : null}
    </li>
  )
}

/** 确认框里选的还原：默认选项保留之后新存的记忆，full 是完整还原。 */
type RestoreChoice = 'default' | 'full'

/**
 * 还原的确认框：标题旁「测试中」，下一行说还原前会留一份现在的样子。两个选项各有标题和说明（项目范围才有完整还原；全局只有默认选项，不给单选），
 * 默认选中「保留之后新存的记忆」。完整还原的条数选中时才算：没算出来之前它的说明不带条数，算着时写正在算、没算成时写没算出，两种都让「还原」不可用。
 * 还原更早的一串时说之后几次一并还原；有跳过的另起一句（按选中的选项算）；这次运行处理过矛盾时说它们会重新出现在待处理里。
 * 末尾是选填的「这次整理哪里不满意？」（最多 DREAMS_RESTORE_NOTE_MAX 字，超出的打不进去），写了的随还原发出，下一串运行照它整理。
 * 按钮「取消」「还原」（危险样式），焦点先在「取消」。
 */
function RestoreDialog({ counts, isFullOffered, full, isCountingFull, onChooseFull, onCancel, onConfirm }: {
  counts: RestoreOutcome
  /** 有没有完整还原（项目范围才有）。 */
  isFullOffered: boolean
  /** 完整还原的条数；选中之前、还在算、没算成时没有。 */
  full: RestoreOutcome | undefined
  /** 正在算完整还原的条数。 */
  isCountingFull: boolean
  /** 选中完整还原：去算它的条数。 */
  onChooseFull: () => void
  onCancel: () => void
  onConfirm: (option: RestoreChoice, note: string) => void
}) {
  const t = useT()
  const name = useId()
  const [choice, setChoice] = useState<RestoreChoice>('default')
  const [note, setNote] = useState('')
  // 选了完整还原、条数还没有（在算或没算成）：「还原」不可用，悬停说明同框里那一句
  const isWaiting = choice === 'full' && full === undefined
  const waitingText = isCountingFull ? t('dreams.restore.full.counting') : t('dreams.restore.full.failed')
  const chosen = choice === 'full' ? full : counts
  const options: ReadonlyArray<{ value: RestoreChoice; title: string; text: string }> = [
    { value: 'default', title: t('dreams.restore.option.keep'), text: defaultEffect(t, counts) },
    ...(isFullOffered ? [{ value: 'full' as const, title: t('dreams.restore.option.full'), text: full !== undefined ? fullEffect(t, full) : t('dreams.restore.full.uncounted') }] : []),
  ]
  const later = counts.laterRuns ?? 0
  return (
    <Dialog
      title={t('dreams.restore.title')}
      badge={<Chip variant="neutral">{t('dreams.restore.beta')}</Chip>}
      closeLabel={t('dreams.restore.close')}
      onClose={onCancel}
      footer={(
        <>
          <Button data-autofocus onClick={onCancel}>{t('dreams.restore.cancel')}</Button>
          <Button variant="danger" unavailable={isWaiting ? waitingText : undefined} onClick={() => { onConfirm(choice, note) }}>{t('dreams.restore.confirm')}</Button>
        </>
      )}
    >
      <div className="pm-restore-text">
        <p className="pm-restore-lead">{t('dreams.restore.lead')}</p>
        {options.length > 1
          ? (
            <div className="pm-restore-options" role="radiogroup" aria-label={t('dreams.restore.options')}>
              {options.map(o => (
                <label key={o.value} className={choice === o.value ? 'pm-restore-option pm-restore-option--selected' : 'pm-restore-option'}>
                  <input
                    type="radio" name={name} className="pm-restore-radio" checked={choice === o.value}
                    aria-labelledby={`${name}-${o.value}-title`} aria-describedby={`${name}-${o.value}`}
                    onChange={() => { setChoice(o.value); if (o.value === 'full') onChooseFull() }}
                  />
                  <span className="pm-restore-option-title" id={`${name}-${o.value}-title`}>{o.title}</span>
                  <span className="pm-restore-option-text" id={`${name}-${o.value}`}>{o.text}</span>
                </label>
              ))}
            </div>
          )
          : (
            <div className="pm-restore-option pm-restore-option--only">
              <span className="pm-restore-option-title">{options[0]!.title}</span>
              <span className="pm-restore-option-text">{options[0]!.text}</span>
            </div>
          )}
        {isWaiting ? (isCountingFull ? <p role="status">{waitingText}</p> : <p className="pm-pending-error" role="alert">{waitingText}</p>) : null}
        {later > 0 ? <p>{t(later === 1 ? 'dreams.restore.laterRuns.one' : 'dreams.restore.laterRuns', { k: formatNumber(later) })}</p> : null}
        {chosen !== undefined && chosen.skipped > 0 ? <p>{t(chosen.skipped === 1 ? 'dreams.restore.skipped.one' : 'dreams.restore.skipped', { n: formatNumber(chosen.skipped) })}</p> : null}
        {(counts.findings ?? 0) > 0 ? <p>{t('dreams.restore.findings')}</p> : null}
        <div className="pm-restore-note">
          <RequestBox
            id={name} label={t('dreams.restore.note.label')} value={note} placeholder={t('dreams.restore.note.placeholder')} autoFocus={false}
            onChange={(value) => { setNote([...value].slice(0, DREAMS_RESTORE_NOTE_MAX).join('')) }}
          />
          <p className="pm-restore-note-hint">{t('dreams.restore.note.hint')}</p>
        </div>
      </div>
    </Dialog>
  )
}

/** 完整还原的说明：之后新存的几条移到最近删除、之后改过的几条回到当时的样子，为 0 的半句省掉。英文按单复数取句子。 */
function fullEffect(t: Translate, { restored: m, created: n }: RestoreOutcome): string {
  const params = { n: formatNumber(n), m: formatNumber(m) }
  if (n > 0 && m > 0) {
    const key: LocaleKey = n === 1 ? (m === 1 ? 'dreams.restore.full.oneEach' : 'dreams.restore.full.oneNew')
      : m === 1 ? 'dreams.restore.full.oneChanged' : 'dreams.restore.full'
    return t(key, params)
  }
  if (n > 0) return t(n === 1 ? 'dreams.restore.full.newOnly.one' : 'dreams.restore.full.newOnly', params)
  if (m > 0) return t(m === 1 ? 'dreams.restore.full.changedOnly.one' : 'dreams.restore.full.changedOnly', params)
  return t('dreams.restore.full.none')
}

/** 默认选项的说明：动过、新建的几条，其中之后又改过的，最后是只移除历史版本的；都没有时说没有要还原的记忆。 */
function defaultEffect(t: Translate, counts: RestoreOutcome): string {
  const { restored, created, changedAfter: k, historyOnly: h = 0 } = counts
  const sentences = [
    ...(restored + created > 0 || h === 0 ? [changedEffect(t, counts)] : []),
    ...(k > 0 ? [t(k === 1 ? 'dreams.restore.changedAfter.one' : 'dreams.restore.changedAfter', { k: formatNumber(k) })] : []),
    ...(h > 0 ? [t(h === 1 ? 'dreams.restore.historyOnly.one' : 'dreams.restore.historyOnly', { n: formatNumber(h) })] : []),
  ]
  return sentences.reduce((first, second) => t('conflict.twoSentences', { first, second }))
}

/** 动过的、新建的各有几条，为 0 的半句省掉。英文按单复数取句子。 */
function changedEffect(t: Translate, { restored: n, created: m }: RestoreOutcome): string {
  const params = { n: formatNumber(n), m: formatNumber(m) }
  if (n > 0 && m > 0) {
    const key: LocaleKey = n === 1 ? (m === 1 ? 'dreams.restore.effect.oneEach' : 'dreams.restore.effect.oneChanged')
      : m === 1 ? 'dreams.restore.effect.oneCreated' : 'dreams.restore.effect'
    return t(key, params)
  }
  if (n > 0) return t(n === 1 ? 'dreams.restore.changedOnly.one' : 'dreams.restore.changedOnly', params)
  if (m > 0) return t(m === 1 ? 'dreams.restore.createdOnly.one' : 'dreams.restore.createdOnly', params)
  return t('dreams.restore.none')
}

/** 还原跳过一条的原因（服务端的 RESTORE_SKIP_REASONS）；不认识的写其他原因带原文代码。 */
const SKIP_REASON_KEYS: Readonly<Record<string, LocaleKey>> = {
  'gone': 'dreams.restore.skip.gone',
  'moved': 'dreams.restore.skip.moved',
  'user-deleted': 'dreams.restore.skip.userDeleted',
  // 运行之后新存、被梦境动过，那次改动的改前快照已经不在了
  'no-snapshot': 'dreams.restore.skip.noSnapshot',
  // 完整还原：运行之前就有、从别的范围移进来的
  'moved-in': 'dreams.restore.skip.movedIn',
}

/** 还原做成后跳过的几条：每条写名字和原因。 */
function RestoreSkipped({ run, items }: { run: DreamsRunReport; items: RestoreOutcome['skippedItems'] }) {
  const t = useT()
  return (
    <div className="pm-dreams-sessions">
      <p className="pm-dreams-note">{t('dreams.restore.skippedList', { n: formatNumber(items.length) })}</p>
      <ul className="pm-dreams-rows pm-dreams-session-items">
        {items.map((item) => {
          const known = SKIP_REASON_KEYS[item.reason]
          const reason = known !== undefined ? t(known) : t('dreams.restore.skip.other', { code: item.reason })
          return <li key={item.memoryId} className="pm-dreams-row-sub">{t('dreams.restore.skippedItem', { name: nameOf(t, run, item.memoryId), reason })}</li>
        })}
      </ul>
    </div>
  )
}

const FIELDS = ['name', 'summary', 'content', 'tags', 'factTime', 'validFrom', 'validTo', 'recall'] as const
const fieldName = (t: Translate, field: string) => ((FIELDS as readonly string[]).includes(field) ? t(`dreams.field.${field as (typeof FIELDS)[number]}`) : field)
/** 句首的字段名：首字母大写（英文的字段名在句中小写）。 */
const fieldTitle = (t: Translate, field: string) => {
  const name = fieldName(t, field)
  return name.charAt(0).toLocaleUpperCase() + name.slice(1)
}
/** 有效期两个字段：报告里存的是毫秒数（早于 1970 年的是负数），按日期写。 */
const DATE_FIELDS: readonly string[] = ['validFrom', 'validTo']
/** 有效期字段的值读成毫秒数；不是整数的（读不成）返回 undefined，照原样写。 */
const msOf = (field: string, text: string | undefined) => (text !== undefined && DATE_FIELDS.includes(field) && /^-?\d+$/.test(text) ? Number(text) : undefined)

/**
 * 一条改动下面写的白话：成组的说合在一起；改写说改了名称、摘要、正文里的哪些（改前改后在折叠里）；
 * 标签写加了、去掉了哪些；时间类字段、召回档位直接写改前改后；其余种类沿用一句后果，不认识的带原文代码。
 */
function changeLines(t: Translate, change: ChangeShape, now: number): string[] {
  if (change.group !== undefined) return [t('dreams.effect.group', { n: formatNumber(change.ops?.length ?? 1) })]
  const details = change.details ?? []
  const inline = FIELD_KINDS.includes(change.kind) ? details.flatMap(d => d.fields.filter(f => !FOLD_FIELDS.includes(f)).flatMap(f => inlineLines(t, d, f, now))) : []
  if (change.kind !== 'edit') {
    // 调有效期、调档位写得出改前改后时就只写那一句
    if (inline.length > 0) return inline
    return [(CHANGE_KINDS as readonly string[]).includes(change.kind)
      ? t(`dreams.effect.${change.kind as Exclude<(typeof CHANGE_KINDS)[number], 'edit'>}`)
      : t('dreams.effect.other', { code: change.kind })]
  }
  const folded = [...new Set(details.flatMap(d => d.fields.filter(f => FOLD_FIELDS.includes(f))))]
  if (folded.length === 0 && inline.length === 0) return [t('dreams.effect.edit.unknown')]
  return [...(folded.length > 0 ? [t('dreams.effect.edit', { fields: folded.map(f => fieldName(t, f)).join(t('dreams.effect.sep')) })] : []), ...inline]
}

/** 一个字段的值怎么写：有值加引号；没有值按服务端写的原因说，原因不认识或没写（上一个发布版的进程）写读不到。 */
function valueText(t: Translate, text: string | undefined, state: string | undefined): string {
  return text !== undefined ? t('dreams.details.value', { text })
    : state === 'empty' ? t('dreams.details.empty')
      : state === 'changed' ? t('dreams.details.afterChanged')
        : state === 'unreadable' ? t('dreams.details.afterUnreadable')
          : t('dreams.details.unknown')
}

const clip = (text: string | undefined) => (text === undefined || text.length <= INLINE_MAX ? text : `${text.slice(0, INLINE_MAX)}…`)

/** 标签值读成字符串数组；没有值（空）是空数组；不是合法的字符串数组返回 undefined。 */
function tagsOf(text: string | undefined, state: string | undefined): string[] | undefined {
  if (text === undefined) return state === 'empty' ? [] : undefined
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) && value.every(v => typeof v === 'string') ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 直接写在行里的一个字段：标签两侧都读得成数组时算出加了、去掉了哪些，否则每一侧单独写（读得成数组的按标签列，读不成的退回原字符串）；
 * 有效期按日期写（不是数字的照原样；改前改后同一天、值不同时带上时刻，不然看不出改了什么）；其余写改前 → 改后，值过长截断。
 */
function inlineLines(t: Translate, d: Detail, field: string, now: number): string[] {
  const sep = t('dreams.effect.sep')
  if (field === 'tags') {
    const before = d.before === undefined ? undefined : tagsOf(d.before.tags, d.beforeStates?.tags)
    const after = tagsOf(d.after.tags, d.afterStates?.tags)
    if (before !== undefined && after !== undefined) {
      const added = after.filter(tag => !before.includes(tag))
      const removed = before.filter(tag => !after.includes(tag))
      return [
        ...(added.length > 0 ? [t('dreams.effect.tagsAdded', { tags: added.join(sep) })] : []),
        ...(removed.length > 0 ? [t('dreams.effect.tagsRemoved', { tags: removed.join(sep) })] : []),
      ]
    }
  }
  const beforeMs = msOf(field, d.before?.[field])
  const afterMs = msOf(field, d.after[field])
  const withTime = beforeMs !== undefined && afterMs !== undefined && beforeMs !== afterMs
    && formatCalendarDay(beforeMs, now, t) === formatCalendarDay(afterMs, now, t)
  const side = (text: string | undefined, state: string | undefined) => {
    const tags = field === 'tags' && text !== undefined ? tagsOf(text, state) : undefined
    if (tags !== undefined) return tags.length === 0 ? t('dreams.details.empty') : t('dreams.details.value', { text: tags.join(sep) })
    const ms = msOf(field, text)
    const shown = text === undefined ? undefined
      : field === 'recall' ? recallName(t, text)
        : ms !== undefined ? (withTime ? formatDayTime : formatCalendarDay)(ms, now, t)
          : text
    return valueText(t, clip(shown), state)
  }
  return [t('dreams.details.row', {
    field: fieldTitle(t, field),
    before: d.before === undefined ? t('dreams.details.beforeGone') : side(d.before[field], d.beforeStates?.[field]),
    after: side(d.after[field], d.afterStates?.[field]),
  })]
}

/** 召回档位写设置页上的名字；不认识的取值照原样。 */
function recallName(t: Translate, value: string): string {
  if (value === 'unlisted') return t('dreams.recall.unlisted')
  return (RECALL_MODES as readonly string[]).includes(value) ? t(`settings.type.recall.${value as (typeof RECALL_MODES)[number]}`) : value
}

/** 处理矛盾这一行的说法：按处理方式分，不认识的写通用句。 */
function resultKey(change: string): LocaleKey {
  if (change === 'correct') return 'dreams.result.corrected'
  if (change === 'state-change') return 'dreams.result.versioned'
  return 'dreams.result.resolved'
}

/** 只留要展开看的字段（名称、摘要、正文）。 */
const foldDetails = (details: readonly Detail[]) =>
  details.flatMap(d => (d.fields.some(f => FOLD_FIELDS.includes(f)) ? [{ ...d, fields: d.fields.filter(f => FOLD_FIELDS.includes(f)) }] : []))

/** 「看改前改后」：逐条逐字段写改前、改后，全文不截断。 */
function ChangeDetails({ details }: { details: readonly Detail[] }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const id = useId()
  return (
    <>
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.details.toggle')}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen
        ? (
          <div id={id} className="pm-dreams-details">
            {details.flatMap(d => d.fields.map(field => (
              <div key={`${d.memoryId}|${field}`} className="pm-dreams-diff">
                <p className="pm-dreams-diff-field">{fieldTitle(t, field)}</p>
                <p className="pm-dreams-row-sub">
                  {t('dreams.details.before', { value: d.before === undefined ? t('dreams.details.beforeGone') : valueText(t, d.before[field], d.beforeStates?.[field]) })}
                </p>
                <p className="pm-dreams-row-sub">{t('dreams.details.after', { value: valueText(t, d.after[field], d.afterStates?.[field]) })}</p>
              </div>
            )))}
          </div>
        )
        : null}
    </>
  )
}

/** 主题一行：列出名字，超过 3 个写另有几个。 */
function topicsText(t: Translate, topics: readonly string[]): string {
  const names = topics.slice(0, SHOWN_TOPICS).join(t('dreams.effect.sep'))
  return topics.length > SHOWN_TOPICS
    ? t('dreams.index.topicsMore', { names, n: formatNumber(topics.length - SHOWN_TOPICS) })
    : t('dreams.index.topics', { names })
}

const opKey = (entryId: string, op: string) => `op|${entryId}|${op}`

/**
 * 逐项撤销回 stale 时的说法：挡住它的原因（服务端带了的话）在最近删除里、有记忆已彻底删除、被别的记忆当作依据、有文件读不出另写，
 * 其余说之后又改过。
 */
function staleText(t: Translate, block: UndoBlock | undefined, name: string): string {
  switch (block?.reason) {
    case 'deleted': return t('dreams.runs.undo.deleted', { name })
    case 'member-deleted': return t('dreams.runs.memberDeleted')
    case 'premise': return t('dreams.runs.undo.premise', { name, who: dependentsText(t, block) })
    case 'unreadable': return t('dreams.runs.undo.unreadable', { name, where: unreadableAt(t, block) })
    default: return t('dreams.runs.undo.stale', { name })
  }
}

/** 把它当作依据的记忆：点名第一条，不止一条时带总数。 */
function dependentsText(t: Translate, block: UndoBlock): string {
  const name = block.dependents![0]!.name
  const n = block.dependentCount!
  if (n === 1) return t('dreams.runs.dependents.one', { name })
  // 只多一条另用一句：英文要用单数
  return t(n === 2 ? 'dreams.runs.dependents.many.one' : 'dreams.runs.dependents.many', { name, n: formatNumber(n), more: formatNumber(n - 1) })
}

/** 读不出的位置（服务端查到了才有）。 */
const unreadableAt = (t: Translate, block: UndoBlock) => (block.path === undefined ? '' : t('dreams.runs.unreadableAt', { path: block.path }))

/** 补上的一项写什么：补回历史版本、补上缺的内容；不认识的种类写通用说明带原文代码。 */
function filledText(t: Translate, run: DreamsRunReport, f: Filled | Proposal): string {
  const name = nameOf(t, run, f.memoryId)
  return f.kind === 'recovered' ? t('dreams.drill.recovered', { name })
    : f.kind === 'refine' ? t('dreams.drill.refine', { name })
      : t('dreams.drill.filledOther', { name, code: f.kind })
}

/** 会话结果 → 文案；更新过已有记忆的才写更新几条；不认识的写「没读完」带原文代码。 */
function sessionStateText(t: Translate, s: NonNullable<DreamsRunReport['review']>['sessions'][number], items: readonly ReviewItem[]): ReactNode {
  const numberOf = (action: string) => items.filter(i => i.sessionId === s.sessionId && i.action === action).length
  const count = (action: string) => formatNumber(numberOf(action))
  switch (s.state) {
    case 'reviewed': return t(numberOf('updated') > 0 ? 'dreams.review.state.reviewedUpdated' : 'dreams.review.state.reviewed', {
      seq: formatNumber(s.throughSeq ?? 0), a: count('created'), b: count('corroborated'), c: count('handed'), d: count('updated'),
    })
    case 'no-new-messages': return t('dreams.review.state.noNew')
    case 'invalid': return t('dreams.review.state.invalid')
    case 'failed': return t('dreams.review.state.failed')
    case 'incomplete':
      if (s.reason === 'log-unreadable') return t('dreams.review.state.logUnreadable')
      if (s.reason === 'mark-mismatch') return t('dreams.review.state.markMismatch')
      if (s.reason === 'header-mismatch' || s.reason === 'seq-gap' || s.reason === 'boundary-unknown') return t('dreams.review.state.logIncomplete')
      break
    case 'stopped':
      if (s.reason === 'archived') return t('dreams.review.state.archived')
      if (s.reason === 'no-review') return t('dreams.review.state.noReview')
      if (s.reason === 'stopped') return t('dreams.review.state.stopped')
      if (s.reason === 'review-off' || s.reason === 'review-unknown') return t('dreams.review.state.reviewOff')
      break
  }
  return withCode(t('dreams.review.state.otherCode', { code: '\u0000' }), s.reason === undefined ? s.state : `${s.state} · ${s.reason}`)
}

const UNAVAILABLE = ['sessions-unlisted', 'archive-unknown', 'no-review-unknown'] as const

/** 「看了哪些对话」：回看补记每个会话读到哪，以及没进改动清单的条目（跳过的、已有出处的、交给你的稿）。默认收起。 */
function Sessions({ run, receipts }: { run: DreamsRunReport; receipts: ReadonlySet<string> }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const id = useId()
  const review = run.review!
  const reason = review.unavailable?.reason
  return (
    <div className="pm-dreams-sessions">
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.runs.sessions')}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen
        ? (
          <div id={id} className="pm-dreams-details">
            {reason !== undefined
              ? <p className="pm-dreams-row-sub">{t((UNAVAILABLE as readonly string[]).includes(reason) ? `dreams.review.unavailable.${reason as (typeof UNAVAILABLE)[number]}` : 'dreams.review.unavailable.other')}</p>
              : null}
            {review.sessions.map((s) => {
              const items = review.items.filter(i => i.sessionId === s.sessionId && !receipts.has(i.id))
              return (
                <Fragment key={s.sessionId}>
                  <p className="pm-dreams-session">
                    <span className="pm-dreams-row-text pm-dreams-run-session-title">{t('dreams.review.session', { title: sessionTitle(t, run, s.sessionId) })}</span>
                    <span className="pm-dreams-row-sub">{sessionStateText(t, s, review.items)}</span>
                  </p>
                  {items.length > 0
                    ? (
                      <ul className="pm-dreams-rows pm-dreams-session-items">
                        {items.map(item => (
                          <li key={item.id} className="pm-dreams-row">
                            <span className="pm-dreams-row-text">{reviewItemText(t, run, item)}</span>
                            {item.action === 'handed' && item.draftState !== 'open' ? <p className="pm-dreams-row-sub">{handedState(t, item)}</p> : null}
                            {/* 等你看的稿那一块已有正文；处理过的、状态读不懂的在这里照列 */}
                            {item.action === 'handed' && item.draft !== undefined && !item.isAdoptable
                              ? <p className="pm-dreams-row-sub pm-dreams-plain">{item.draft.content}</p>
                              : null}
                          </li>
                        ))}
                      </ul>
                    )
                    : null}
                </Fragment>
              )
            })}
          </div>
        )
        : null}
    </div>
  )
}

/** 补记写下、补证的那一条的名字：报告按它所在的范围取的优先（可能是全局那条）。 */
const itemName = (t: Translate, run: DreamsRunReport, item: ReviewItem) => scopedName(t, run, item.memoryId, item.scope, item.name)

function reviewItemText(t: Translate, run: DreamsRunReport, item: ReviewItem): ReactNode {
  switch (item.action) {
    case 'created': return t('dreams.review.item.created', { name: itemName(t, run, item) })
    case 'corroborated': return t('dreams.review.item.corroborated', { name: itemName(t, run, item) })
    case 'updated': return t('dreams.review.item.updated', { name: itemName(t, run, item) })
    case 'recovered': return t('dreams.drill.recovered', { name: itemName(t, run, item) })
    case 'already-anchored': return t('dreams.review.item.alreadyAnchored', { name: itemName(t, run, item) })
    case 'skipped': {
      // 跳过的原因用运行跳过那一行的同一套句子；回看补记这一步不是体检，按原因码归组
      const reason = item.reason ?? ''
      // 不计进跳过几处，不归进原因组
      if (reason === 'older-than-update') return t('dreams.review.item.skipped', { reason: t('dreams.review.item.olderThanUpdate') })
      const group = skipGroupOf('session-review', reason)
      return skipText(t, group, [reason], text => t('dreams.review.item.skipped', { reason: text }))
    }
    case 'handed': return t('dreams.review.item.handed', { name: item.draft?.name ?? t('dreams.runs.gone') })
    default: return withCode(t('dreams.review.item.otherCode', { code: '\u0000' }), item.action)
  }
}

/** 交给你的稿处理过之后怎样：采纳了（又撤了）、忽略了；读不懂的状态写通用说明带原文代码。还开着的在「等你看的稿」里，调用方不列状态行。 */
function handedState(t: Translate, item: ReviewItem): ReactNode {
  if (item.draftState === 'adopted') return item.isUndone === true ? t('dreams.review.item.adoptedUndone') : t('dreams.review.item.adopted')
  if (item.draftState === 'dismissed') return t('dreams.review.item.dismissed')
  return withCode(t('dreams.review.item.stateOther', { code: '\u0000' }), item.draftState ?? '')
}

export const runReportCss = `
/* 运行记录放在模块灰块里：每次一行，行间细线；块里的说明、空态、读不到也按块内边距排 */
.pm-dreams-runs-block { display: flex; flex-direction: column; }
.pm-dreams-runs-block > .pm-dreams-note, .pm-dreams-runs-block > .pm-tab-message { padding: 12px 16px 0; }
.pm-dreams-runs-block > .pm-tab-message:last-child, .pm-dreams-runs-block > .pm-dreams-more:last-child { padding-bottom: 12px; }
.pm-dreams-runs-block > .pm-dreams-more { align-self: flex-start; margin: 8px 16px 12px; }
.pm-dreams-runs, .pm-dreams-rows { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
.pm-dreams-runs { gap: 0; }
.pm-dreams-run-item { display: flex; flex-direction: column; gap: 8px; padding: 4px 16px; }
.pm-dreams-run-item:last-child { padding-bottom: 8px; }
.pm-dreams-run-item + .pm-dreams-run-item { box-shadow: inset 0 .5px 0 var(--pm-line); }
.pm-dreams-run-head { display: flex; align-items: center; gap: 8px; min-height: 40px; }
.pm-dreams-run-toggle { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; line-height: 1.5; }
.pm-dreams-run-summary { flex: 1 1 0; min-width: 0; margin-left: 8px; font-size: 13px; font-weight: 400; color: var(--pm-text-2); text-align: right; overflow-wrap: anywhere; }
.pm-dreams-run-body { display: flex; flex-direction: column; gap: 12px; padding: 0 0 8px; }
.pm-dreams-restore-tail { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.pm-dreams-run-body > .pm-dreams-more, .pm-dreams-sessions > .pm-dreams-more { align-self: flex-start; }
.pm-dreams-row { position: relative; display: flex; flex-direction: column; gap: 4px; border-radius: 8px; }
.pm-dreams-row-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
.pm-dreams-row-text { flex: 1; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-dreams-row-main > .pm-dreams-row-text { flex: 1 1 10em; }
.pm-dreams-row-sub, .pm-dreams-row-note, .pm-dreams-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-dreams-oneline { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pm-dreams-plain { white-space: pre-wrap; }
.pm-dreams-session { display: flex; flex-direction: column; margin: 4px 0 0; }
.pm-dreams-run-session-title { font-weight: 600; }
.pm-dreams-session-items { padding-left: 12px; }
.pm-dreams-sessions { display: flex; flex-direction: column; gap: 6px; }
.pm-dreams-details { display: flex; flex-direction: column; gap: 6px; padding-left: 12px; }
.pm-dreams-diff { display: flex; flex-direction: column; gap: 2px; }
.pm-dreams-diff-field { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
/* 上次还原没做完：排在运行列表上面，和下面的运行之间一条细线；说明和按钮对齐标题文字（圆点 8px + 间距 8px） */
.pm-dreams-interrupted { display: flex; flex-direction: column; gap: 6px; padding: 12px 16px; box-shadow: inset 0 -.5px 0 var(--pm-line); }
.pm-dreams-interrupted-title { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-interrupted > :not(.pm-dreams-interrupted-title) { margin-left: 16px; }
.pm-dreams-interrupted-actions { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 2px; }
/* 还原的确认框：标题下一行说明是次文字，默认选项的说明和跳过的条数是正文 */
.pm-restore-text { display: flex; flex-direction: column; gap: 8px; }
.pm-restore-text > p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--pm-text); }
.pm-restore-text > .pm-restore-lead { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/* 还原的两个选项：单选卡，整个卡身是单选框（透明的 radio 盖满卡身），没有圆点；选中是平台底色加细描边（同设置页的场景卡） */
.pm-restore-options { display: flex; flex-direction: column; gap: 8px; }
.pm-restore-option {
  position: relative; display: flex; flex-direction: column; gap: 4px; padding: 12px 14px; border: .5px solid var(--pm-line-card); border-radius: var(--pm-radius-md);
  transition: border-color .16s, background .16s;
}
.pm-restore-option--selected { border-color: var(--pm-line-selected); background: var(--pm-bg-block); }
.pm-restore-option--only { border-color: transparent; background: var(--pm-bg-block); }
.pm-restore-option:not(.pm-restore-option--selected):not(.pm-restore-option--only):has(.pm-restore-radio:hover) { background: var(--pm-hover); }
.pm-restore-option:has(.pm-restore-radio:focus-visible) { outline: var(--pm-focus-width) solid var(--pm-focus); outline-offset: 2px; }
.pm-restore-radio { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.pm-restore-option-title { font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--pm-text); }
.pm-restore-option-text { font-size: 13px; line-height: 1.6; color: var(--pm-text-2); }
.pm-restore-note { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
.pm-restore-note > .pm-restore-note-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-undo-restore { display: flex; flex-direction: column; gap: 6px; }
/* 单独一块的撤回：标题前没有状态点，内容不缩进；按钮跟着标题靠左 */
.pm-dreams-loose-undo > :not(.pm-dreams-interrupted-title) { margin-left: 0; }
.pm-dreams-loose-undo .pm-dreams-restore-tail { justify-content: flex-start; }
.pm-dreams-code { font-family: var(--pm-font-mono); font-size: 11px; }
`
