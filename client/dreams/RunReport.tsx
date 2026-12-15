/**
 * 运行记录：每次运行一行可折叠的标题「时间 · 状态」。最近一次展开，其余收起，超过 5 次的收进「展开更早的」。
 * 标题行右侧是一行概要（改了几条记忆、整理了几个主题、几份稿等你看），收起时也看得到。展开后依次是：「改了哪些记忆」，一条改动一行
 * （处理矛盾、补上的内容、采纳过的稿、回看补记写下的都在这里），先露 5 行 → 主题名 → 「有 N 份稿等你看」→「看了哪些对话」（默认收起）
 * → 末尾「撤销这次全部」。
 * - 一行写记忆名和一句白话：标签写加了、去掉了哪些（只有一侧读得到时那一侧照列标签）；时间类字段、召回档位直接写改前改后，
 *   有效期按日期写；名称、摘要、正文的改前改后收在「看改前改后」里。不放依据引文。
 * - 撤销按钮能不能点只作提示，以点下时 undo 的结果为准；正在运行的那次显示、不能撤；改前快照过了保留期的不给按钮，写过期。
 *   每行按报告里的回执 op 给单撤。
 * - 整批撤销先原位确认；全有或全无，被挡住时写卡在哪一项（失败结果的 undoBlock），名称点了展开这次运行和整份清单、把焦点放到那一项。
 *   要动别的项目时同其他命令原位确认，确认后带 allowCrossWorkspace 重发。
 *   没有补记报告的运行撤完后条目就没了，这次停留期间仍按上一次见到的列着、标已整批撤销。整批撤销过的运行只在标题写一次，各行不再挂已撤销。
 *   整批撤销有没撤成的（这次停留里跳过了几处，或报告说没撤完）不标已整批撤销：剩下的照常能逐项撤、能再撤一次全部，写一句没撤完。
 * - 「展开其余 N 条」「展开更早的 N 次」之后焦点落到新露出的第一项。
 * - 模型写的理由、会话标题、记忆名按纯文本显示；不认识的种类、状态、原因走通用文案并带原文代码。
 */
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { retentionDays, type DreamsRunReport, type RunBlockReason } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { useCommandRunner, type CommandRunner } from '../command/useCommandRunner.ts'
import type { UndoBlock } from '../command/protocol.ts'
import type { BorrowedSession } from '../gateway.ts'
import { formatCalendarDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type PageScope } from '../nav.ts'
import { RECALL_MODES } from '../settings/config.ts'
import { FlashRow } from '../library/shared.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { focusRevealed } from '../ui/focus-return.ts'
import { DisclosureRow } from '../ui/DisclosureRow.tsx'
import { Icon } from '../ui/Icon.tsx'
import { Module } from '../ui/Module.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { dreamsCauseText } from './cause-text.ts'
import { nameOf, scopedName, sessionTitle } from './names.ts'
import { draftCount, runItems, type Proposal, type ReportLoad, type ReviewItem, type RunItem } from './report.ts'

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

/** 整批撤销的结果：做成（没撤的处数）或被挡住。 */
type WholeUndo = { kind: 'undone'; skipped: number } | { kind: 'blocked'; block: UndoBlock | undefined }

export function RunReport({ scope, session, load, isOff, focus, now, headingRef, onChanged, onShowDrafts }: {
  scope: PageScope
  session: BorrowedSession
  load: ReportLoad
  /** 这个范围的梦境关着（有记录时上方写一句）。 */
  isOff: boolean
  /** 立即运行刚做完的那次：展开并滚到它（nonce 每次运行换新，同一批次再跑一次也展开）。 */
  focus?: { entryId: string; nonce: number } | undefined
  now: number
  /** 运行记录的标题（从别处跳过来时焦点落在它上面）。 */
  headingRef?: Ref<HTMLHeadingElement>
  onChanged: () => void
  /** 点了「有 N 份稿等你看」：调用方在本页展开梦境稿所在的那一档。 */
  onShowDrafts: () => void
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const [isMore, setMore] = useState(false)
  const [whole, setWhole] = useState<ReadonlyMap<string, WholeUndo>>(new Map())
  const root = useRef<HTMLDivElement>(null)
  const isRevealingRun = useRef(false)
  useLayoutEffect(() => {
    if (!isRevealingRun.current) return
    isRevealingRun.current = false
    focusRevealed(root.current?.querySelectorAll<HTMLElement>('.pm-dreams-run-item')[SHOWN])
  })
  const seen = useRef(new Map<string, RunItem>())
  // 同一串的几次合成一项（见 runItems）
  const items = runItems(load.kind === 'ready' ? load.report.runs : [])
  for (const item of items) seen.current.set(item.run.entryId, item)
  // 撤完后条目没了的：按上一次见到的接着列
  const kept = [...whole].flatMap(([id, w]) => (w.kind === 'undone' && !items.some(i => i.run.entryId === id) ? [seen.current.get(id)!] : []))
  const list = [...items, ...kept].sort((a, b) => b.run.at - a.run.at)
  const shown = isMore ? list : list.slice(0, SHOWN)

  let body: ReactNode
  if (load.kind === 'loading') body = <p className="pm-tab-message" role="status">{t('dreams.runs.loading')}</p>
  else if (load.kind !== 'ready') body = <p className="pm-tab-message" role="status">{t('dreams.runs.unreadable')}</p>
  else {
    // 改前版本过期、撤销后最近删除里留几天：都按这份报告读到时的保留期写
    const days = retentionDays(load.report.retentionMs)
    body = (
      <>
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
                  entryIds={entryIds}
                  entryOf={entryOf}
                  scope={scope}
                  isFirst={i === 0}
                  runner={runner}
                  whole={whole.get(r.entryId)}
                  retentionDays={days}
                  focusNonce={focus !== undefined && entryIds.includes(focus.entryId) ? focus.nonce : undefined}
                  now={now}
                  onWhole={(w) => { setWhole(prev => new Map(prev).set(r.entryId, w)); if (w.kind === 'undone') onChanged() }}
                  onChanged={onChanged}
                  onShowDrafts={onShowDrafts}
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
  return (
    <Module title={t('dreams.runs.title')} count={list.length > 0 ? formatNumber(list.length) : undefined} headingRef={headingRef}>
      <div ref={root} className="pm-dreams-runs-block">{body}</div>
    </Module>
  )
}

/**
 * 一次运行动到了几条记忆：直接做了的、撤过的、处理矛盾实际改到的、补上的、采纳过的稿、回看补记写下的，按记忆去重。
 * 运行记录里这次的概要和梦境页概览卡的「整理了 N 条」都按它数。
 */
export function changedMemoryCount(run: DreamsRunReport): number {
  const withId = (list: ReadonlyArray<{ memoryId?: string | undefined }>) => list.flatMap(x => (x.memoryId === undefined ? [] : [x.memoryId]))
  return new Set([
    ...run.changes.map(c => c.memoryId),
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

/**
 * 这次运行已整批撤销、一处不剩：报告说 undone，或这次停留里整批撤销做成且没有跳过的。
 * 整批撤销跳过了几处（或刷新后报告说没撤完）时剩下的照常能撤，不算。
 */
const isWhollyUndone = (run: DreamsRunReport, whole: WholeUndo | undefined) =>
  run.state === 'undone' || (whole?.kind === 'undone' && whole.skipped === 0)

function stateText(t: Translate, run: DreamsRunReport, whole: WholeUndo | undefined): string {
  if (isWhollyUndone(run, whole)) return t('dreams.runs.state.undone')
  switch (run.state) {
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

/** 清单里的一行：头（徽标和名字，或一整句）、下面的白话句、可展开的改前改后、撤销位。 */
type Row = {
  key: string
  /** 这一行代表的回执 op：整批撤销被其中任一条挡住时按它找到这一行。 */
  ops: readonly string[]
  /** 这一行改到的记忆：概要按它数改了几条记忆（同一条的几行只算一次）。 */
  memoryIds: readonly string[]
  head: ReactNode
  lines: readonly ReactNode[]
  details: readonly Detail[]
  undo: ReactNode
  feedbackId: string | undefined
}

function Run({ run, entryIds, entryOf, scope, isFirst, runner, whole, retentionDays, focusNonce, now, onWhole, onChanged, onShowDrafts }: {
  /** 这一项的报告（一串合成的，见 runItems）。 */
  run: DreamsRunReport
  /** 这一项的批次条目，新到旧：整批撤销逐个发。 */
  entryIds: readonly string[]
  /** 回执所在的批次条目：逐项撤销按它发。 */
  entryOf: (op: string) => string
  scope: PageScope
  isFirst: boolean
  runner: CommandRunner
  whole: WholeUndo | undefined
  retentionDays: number
  focusNonce: number | undefined
  now: number
  onWhole: (w: WholeUndo) => void
  onChanged: () => void
  onShowDrafts: () => void
}) {
  const t = useT()
  const [isOpen, setOpen] = useState(isFirst)
  const [isAllRows, setAllRows] = useState(false)
  const [isConfirming, setConfirming] = useState(false)
  const [flashOp, setFlashOp] = useState<string>()
  // 这次停留里单撤做成的：重取前这一行先写已撤销；重取后撤过的项由报告给出（undoneChanges，矛盾组没了 op）
  const [undoneKeys, setUndoneKeys] = useState<ReadonlySet<string>>(new Set())
  const claimed = useRef(new Set<string>())
  const root = useRef<HTMLLIElement>(null)
  const bodyId = useId()
  const isFocusingUndo = useRef(false)
  const isRevealingRow = useRef(false)
  useLayoutEffect(() => {
    if (!isRevealingRow.current) return
    isRevealingRow.current = false
    focusRevealed(root.current?.querySelectorAll<HTMLElement>('.pm-dreams-rows > .pm-dreams-row')[SHOWN_ROWS])
  })
  useEffect(() => {
    if (!isFocusingUndo.current || isConfirming) return
    isFocusingUndo.current = false
    root.current?.querySelector<HTMLButtonElement>('.pm-dreams-undo-all')?.focus()
  })
  // 立即运行做完的是这一次：展开、滚进视野（折起过也重新展开）
  useEffect(() => {
    if (focusNonce === undefined) return
    setOpen(true)
    root.current?.scrollIntoView?.({ block: 'start' })
  }, [focusNonce])
  const isUndone = isWhollyUndone(run, whole)
  const isRunning = run.state === 'running'
  const review = run.review
  const filled = run.drill?.filled ?? []
  // 主题整理不随撤销还原、有成员已彻底删除的组撤不了：都不算能撤的
  const isMemberDeleted = (item: { blockReason?: RunBlockReason | undefined }) => item.blockReason === 'member-deleted'
  const hasUndoable = run.changes.some(c => !isMemberDeleted(c)) || run.results.some(r => r.op !== undefined && !isMemberDeleted(r))
    || [...filled, ...(run.drill?.proposals ?? [])].some(f => f.receiptOp !== undefined && f.isUndone !== true && !isMemberDeleted(f))
  const created = run.changes.filter(c => c.kind === 'create').length
  const wholeKey = `whole|${run.entryId}`

  const undoOne = (key: string, op: string, memoryId: string | undefined) => {
    runner.run(key, { cmd: 'undo', decisionId: entryOf(op), op }, {
      onOk: () => { setUndoneKeys(prev => new Set(prev).add(key)); onChanged() },
      onFailed: (failure) => failure.code === 'stale'
        // 点名挡住的那条：成组的可能挡在组里另一条上（合并组被并进去的那条），服务端回的 undoBlock 指得准
        ? { kind: 'failed', code: 'stale', detail: staleText(t, failure.undoBlock, nameOf(t, run, failure.undoBlock?.memoryId ?? memoryId)), isLocalized: false }
        : failure.code === 'busy' ? { kind: 'failed', code: 'busy', detail: 'dreams.runs.undo.busy', isLocalized: true } : false,
    })
  }
  // 整批撤销：一串的几个批次条目从新到旧逐个撤，没撤的处数相加；被挡住时卡在哪一项（undoBlock）另写；要动别的项目时同其他命令原位确认
  const undoWhole = () => {
    setConfirming(false)
    const undoFrom = (ids: readonly string[], skipped: number) => {
      runner.run(wholeKey, { cmd: 'undo', decisionId: ids[0]! }, {
        onOk: (r) => {
          const total = skipped + (r.undoSkipped ?? 0)
          if (ids.length > 1) undoFrom(ids.slice(1), total)
          else onWhole({ kind: 'undone', skipped: total })
        },
        onFailed: (failure) => {
          if (failure.undoBlock !== undefined || failure.code === 'stale') { onWhole({ kind: 'blocked', block: failure.undoBlock }); return true }
          return failure.code === 'busy' ? { kind: 'failed', code: 'busy', detail: 'dreams.runs.undo.busy', isLocalized: true } : false
        },
      })
    }
    undoFrom(entryIds, 0)
  }
  /** blocked：报告预先算出撤不了的原因（之后又改过、在最近删除里），按钮灰着、悬停说原因。 */
  const undoButton = (key: string, op: string, memoryId: string | undefined, blocked?: string) => {
    if (isUndone) return null
    return (
      <Button variant="ghost" size="sm" unavailable={isRunning ? t('dreams.runs.runningHint') : blocked ?? runner.unavailable(key)} onClick={() => { undoOne(key, op, memoryId) }}>
        {t('dreams.runs.undo')}
      </Button>
    )
  }
  const doneChip = <Chip variant="result">{t('dreams.runs.undone')}</Chip>
  const doneText = (key: string) => (undoneKeys.has(key) ? doneChip : null)
  const expiredNote = <span className="pm-dreams-row-note">{t('dreams.runs.expired', { n: formatNumber(retentionDays) })}</span>
  const deletedNote = <span className="pm-dreams-row-note">{t('dreams.runs.memberDeleted')}</span>
  const changedHint = (blockReason: RunBlockReason | undefined) =>
    (blockReason === 'changed' ? t('dreams.runs.changed') : blockReason === 'deleted' ? t('dreams.runs.deleted') : undefined)
  /**
   * 一个回执的撤销位：有成员已彻底删除的组写明撤不了（整批撤销过也照旧写，它没被撤）；整批撤销过的其余不写（标题已写），
   * 做成了写已撤销，过了保留期写过期，之后又改过、在最近删除里的按钮灰着，否则给按钮。
   */
  const undoSlot = (op: string, memoryId: string | undefined, blockReason: RunBlockReason | undefined) => {
    if (blockReason === 'member-deleted') return deletedNote
    if (isUndone) return null
    const key = opKey(run.entryId, op)
    return doneText(key) ?? (blockReason === 'expired' ? expiredNote : undoButton(key, op, memoryId, changedHint(blockReason)))
  }
  /** 补上的、采纳的稿、回看补记写下的这一行的撤销位：报告说回执已撤的写已撤销（整批撤销过的不写），其余同 undoSlot。 */
  const receiptUndo = (isRowUndone: boolean, op: string | undefined, memoryId: string | undefined, blockReason: RunBlockReason | undefined) =>
    (isRowUndone ? (isUndone ? null : doneChip) : op === undefined ? null : undoSlot(op, memoryId, blockReason))

  // 补上的、采纳的稿、回看补记写下的各自成一行；同一回执的改动并进那一行（带它的改前改后），不再单列
  const receiptItems = (review?.items ?? []).filter(i => i.receiptOp !== undefined)
  const adopted = (run.drill?.proposals ?? []).filter(p => p.receiptOp !== undefined)
  // 这次停留里被这几种行认领过的回执 op：撤完后报告里没了回执，也不再当成一条单独的改动列出来
  for (const op of [...receiptItems.map(i => i.receiptOp!), ...filled.flatMap(f => (f.receiptOp === undefined ? [] : [f.receiptOp])), ...adopted.map(p => p.receiptOp!)]) claimed.current.add(op)
  // 撤过的项：按报告列（重取后、离开再回来都在）
  const served = run.undoneChanges ?? []
  const detailsOf = (op: string | undefined) => (op === undefined ? [] : run.changes.find(c => (c.ops ?? [c.op]).includes(op) && c.kind === 'edit')?.details ?? [])
  const receiptRow = (key: string, op: string | undefined, memoryId: string | undefined, head: ReactNode, lines: readonly ReactNode[], details: readonly Detail[], undo: ReactNode): Row => ({
    key, ops: op === undefined ? [] : [op], memoryIds: memoryId === undefined ? [] : [memoryId], head: <span className="pm-dreams-row-text">{head}</span>, lines, details, undo,
    feedbackId: op === undefined ? undefined : opKey(run.entryId, op),
  })
  const rows: Row[] = [
    ...run.changes.filter(c => !(c.ops ?? [c.op]).some(op => claimed.current.has(op))).map((c): Row => ({
      key: `c|${c.op}`, ops: c.ops ?? [c.op], memoryIds: [c.memoryId],
      head: (
        <>
          <Chip variant="result">{changeChip(t, c)}</Chip>
          <span className="pm-dreams-row-text">{t('dreams.quoted', { text: run.names[c.memoryId] ?? t('dreams.runs.gone') })}</span>
        </>
      ),
      lines: changeLines(t, c, now), details: c.kind === 'edit' ? foldDetails(c.details ?? []) : [],
      undo: undoSlot(c.op, c.memoryId, c.blockReason), feedbackId: opKey(run.entryId, c.op),
    })),
    // 撤过的不进能撤的判断、整批撤销的新建条数，只进清单和概要的计数：这一行说的是这次运行做过什么
    ...served.map((u): Row => ({
      key: `c|${u.op}`, ops: u.ops, memoryIds: [u.memoryId],
      head: (
        <>
          <Chip variant="result">{changeChip(t, u)}</Chip>
          <span className="pm-dreams-row-text">{t('dreams.quoted', { text: run.names[u.memoryId] ?? t('dreams.runs.gone') })}</span>
        </>
      ),
      lines: changeLines(t, u, now), details: [],
      // 整批撤销过的只在标题写一次
      undo: isUndone ? null : doneChip, feedbackId: opKey(run.entryId, u.op),
    })),
    ...run.results.map((r): Row => {
      // 按组记：撤过的组重取后没有 op
      const key = `group|${run.entryId}|${r.group}`
      // 实际改到的记忆：服务端按回执给（组撤完了按记下的撤过的给）
      const targets = r.targets ?? []
      return {
        key, ops: r.ops ?? (r.op === undefined ? [] : [r.op]), memoryIds: targets,
        head: (
          <>
            {r.isImportant === true ? <Chip variant="neutral">{t('dreams.result.important')}</Chip> : null}
            <span className="pm-dreams-row-text">{t(resultKey(r.change), { newer: nameOf(t, run, r.newer), older: nameOf(t, run, r.older) })}</span>
          </>
        ),
        lines: [
          <span key="reason" className="pm-dreams-oneline" title={r.reason}>{r.reason}</span>,
          // 有上限的时刻就按界面语言拼句；旧报告只有服务端存的整句，照原样显示
          ...(r.olderBoundAt !== undefined ? [t('dreams.result.olderBound', { date: formatCalendarDay(r.olderBoundAt, now, t) })]
            : r.olderBoundNote !== undefined ? [r.olderBoundNote] : []),
        ],
        details: foldDetails((r.details ?? []).filter(d => d.kind === 'edit')),
        undo: r.op === undefined ? (isUndone ? null : doneChip)
          : r.blockReason === 'member-deleted' ? deletedNote
            : doneText(key) ?? (r.blockReason === 'expired' ? expiredNote : undoButton(key, r.op, targets[0], changedHint(r.blockReason))),
        feedbackId: key,
      }
    }),
    ...filled.map(f => receiptRow(
      `f|${f.opId}`, f.receiptOp, f.memoryId, filledText(t, run, f), [], foldDetails(detailsOf(f.receiptOp)),
      receiptUndo(f.isUndone === true, f.receiptOp, f.memoryId, f.blockReason),
    )),
    ...adopted.map(p => receiptRow(
      `p|${p.receiptOp!}`, p.receiptOp, p.memoryId, filledText(t, run, p), [], foldDetails(detailsOf(p.receiptOp)),
      receiptUndo(p.isUndone === true, p.receiptOp, p.memoryId, p.blockReason),
    )),
    ...receiptItems.map(item => receiptRow(
      `r|${item.id}`, item.receiptOp, item.memoryId, reviewItemText(t, run, item),
      item.action === 'handed' && item.draftState !== 'open' ? [handedState(t, item)] : [], [],
      // 交给你的稿采纳后又撤：状态行已写，不再挂已撤销
      item.isUndone === true && item.action === 'handed' ? null : receiptUndo(item.isUndone === true, item.receiptOp, item.memoryId, item.blockReason),
    )),
  ]
  const shownRows = isAllRows ? rows : rows.slice(0, SHOWN_ROWS)
  const flashProps = (ops: readonly string[]) => {
    const isFlashing = flashOp !== undefined && ops.includes(flashOp)
    // 一直能接焦点：闪完拿掉 tabIndex 会让焦点掉到页面上；展开其余之后焦点也落在行上
    return { flashing: isFlashing, takesFocus: true, onFlashEnd: () => { setFlashOp(undefined) } }
  }

  const topics = run.indexTopics ?? []
  const drafts = draftCount(run)
  const changedMemories = changedMemoryCount(run)
  const summary = [
    // 整批撤销过的运行：改动都撤了，写撤销了几条，不写改了几条（读起来像改动还在）
    changedMemories > 0 ? t(isUndone ? 'dreams.runs.summary.undoneChanges' : 'dreams.runs.summary.changes', { n: formatNumber(changedMemories) }) : '',
    topics.length > 0 ? t('dreams.runs.summary.topics', { n: formatNumber(topics.length) }) : run.indexOps > 0 ? t('dreams.index.line', { n: formatNumber(run.indexOps) }) : '',
    drafts > 0 ? t('dreams.runs.summary.drafts', { n: formatNumber(drafts) }) : '',
  ].filter(s => s !== '')
  const block = whole?.kind === 'blocked' ? whole.block : undefined
  const isBlocked = whole?.kind === 'blocked'
  const wholeBusy = runner.stateOf(wholeKey).kind === 'busy'

  return (
    <li ref={root} className="pm-dreams-run-item">
      <div className="pm-dreams-run-head">
        <DisclosureRow variant="inline" className="pm-dreams-run-toggle" isOpen={isOpen} controls={bodyId} onToggle={() => { setOpen(!isOpen) }}>
          {t('dreams.runs.head', { time: formatDayTime(run.at, now, t), state: stateText(t, run, whole) })}
          {scope.kind === 'all' ? <Chip variant="neutral">{scopeLabel(run.scope, t)}</Chip> : null}
          {/* 一行概要放在标题行右侧：收起时也看得到这次做了多少 */}
          <span className="pm-dreams-run-summary">{summary.length > 0 ? summary.join(t('dreams.runs.summary.sep')) : t('dreams.runs.nothing')}</span>
        </DisclosureRow>
      </div>
      {whole?.kind === 'undone' && whole.skipped > 0
        ? <p className="pm-dreams-note">{t('dreams.runs.undoAll.skipped', { n: formatNumber(whole.skipped) })}</p>
        : run.isUndoIncomplete === true && !isUndone ? <p className="pm-dreams-note">{t('dreams.runs.undoAll.incomplete')}</p> : null}
      {isBlocked && !wholeBusy
        ? (
          <p className="pm-pending-error pm-dreams-blocked" role="alert">
            <StatusMarker kind="pending" />
            <span>
              {block === undefined
                ? t('dreams.runs.undoAll.blocked.unknown')
                // 彻底删除的记忆没有名称可写：整句不带名称
                : block.reason === 'member-deleted' ? t('dreams.runs.undoAll.blocked.memberDeleted')
                  : blockedText(t, block, nameOf(t, run, block.memoryId), retentionDays, () => {
                    setOpen(true)
                    setAllRows(true)
                    setFlashOp(block.op)
                  })}
            </span>
          </p>
        )
        : null}
      <CommandFeedback runner={runner} id={wholeKey} />
      {isOpen
        ? (
          <div id={bodyId} className="pm-dreams-run-body">
            {run.skipped !== undefined ? <SkippedNote skipped={run.skipped} /> : null}
            {isUndone && review?.items.some(i => i.action === 'handed') ? <p className="pm-dreams-row-sub">{t('dreams.runs.undoAll.undoneReview')}</p> : null}
            {rows.length > 0
              ? (
                <ul className="pm-dreams-rows" aria-label={t('dreams.runs.changes')}>
                  {shownRows.map(row => (
                    <FlashRow key={row.key} className="pm-dreams-row" {...flashProps(row.ops)}>
                      <div className="pm-dreams-row-main">
                        {row.head}
                        {row.undo}
                      </div>
                      {row.lines.map((line, i) => <p key={i} className="pm-dreams-row-sub">{line}</p>)}
                      {row.details.length > 0 ? <ChangeDetails details={row.details} /> : null}
                      {row.feedbackId === undefined ? null : <CommandFeedback runner={runner} id={row.feedbackId} />}
                    </FlashRow>
                  ))}
                </ul>
              )
              : null}
            {!isAllRows && rows.length > SHOWN_ROWS
              ? <button type="button" className="pm-link pm-dreams-more" onClick={() => { isRevealingRow.current = true; setAllRows(true) }}>{t('dreams.runs.moreRows', { n: formatNumber(rows.length - SHOWN_ROWS) })}</button>
              : null}
            {topics.length > 0 ? <p className="pm-dreams-row-sub">{topicsText(t, topics)}</p> : null}
            {run.indexOps > 0 ? <p className="pm-dreams-row-sub">{t('dreams.index.kept')}</p> : null}
            {drafts > 0
              ? <button type="button" className="pm-link pm-dreams-more" onClick={onShowDrafts}>{t(drafts === 1 ? 'dreams.runs.drafts.one' : 'dreams.runs.drafts', { n: formatNumber(drafts) })}</button>
              : null}
            {review !== undefined ? <Sessions run={run} receipts={new Set(receiptItems.map(i => i.id))} /> : null}
            {/* 整批撤销在展开后的末尾：看完这次做了什么再决定 */}
            {isConfirming
              ? (
                <div className="pm-pending-confirm" role="group" aria-label={confirmText(t, created, retentionDays)}>
                  <p className="pm-pending-text">{confirmText(t, created, retentionDays)}</p>
                  <div className="pm-pending-actions">
                    <Button variant="ghost" autoFocus onClick={() => { isFocusingUndo.current = true; setConfirming(false) }}>{t('dreams.runs.undoAll.cancel')}</Button>
                    <Button onClick={undoWhole}>{t('dreams.runs.undoAll.ok')}</Button>
                  </div>
                </div>
              )
              : isUndone || !hasUndoable
                ? null
                : (
                  <div className="pm-dreams-undo-tail">
                    <Button size="sm" className="pm-dreams-undo-all" unavailable={isRunning ? t('dreams.runs.runningHint') : runner.unavailable(wholeKey)} onClick={() => { setConfirming(true) }}>
                      {t('dreams.runs.undoAll')}
                    </Button>
                  </div>
                )}
          </div>
        )
        : null}
    </li>
  )
}

function confirmText(t: Translate, created: number, retentionDays: number): string {
  return created > 0
    ? t(created === 1 ? 'dreams.runs.undoAll.confirmCreated.one' : 'dreams.runs.undoAll.confirmCreated', { n: formatNumber(created), days: formatNumber(retentionDays) })
    : t('dreams.runs.undoAll.confirm')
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
 * 一条改动下面写的白话：成组的说一起撤；改写说改了名称、摘要、正文里的哪些（改前改后在折叠里）；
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

const BLOCKED_KEYS = {
  'changed': 'dreams.runs.undoAll.blocked.changed',
  'expired': 'dreams.runs.undoAll.blocked.expired',
  'kept-third-party': 'dreams.runs.undoAll.blocked.kept',
  'deleted': 'dreams.runs.undoAll.blocked.deleted',
  'premise': 'dreams.runs.undoAll.blocked.premise',
  'unreadable': 'dreams.runs.undoAll.blocked.unreadable',
  'member-deleted': 'dreams.runs.undoAll.blocked.memberDeleted',
} as const satisfies Record<UndoBlock['reason'], LocaleKey>

function blockedText(t: Translate, block: UndoBlock, name: string, retentionDays: number, onPick: () => void): ReactNode {
  const key: LocaleKey = BLOCKED_KEYS[block.reason]
  const extra: Record<string, string> = block.reason === 'premise' ? { who: dependentsText(t, block) } : block.reason === 'unreadable' ? { where: unreadableAt(t, block) } : {}
  const [before, after] = t(key, { name: '\u0000', n: formatNumber(retentionDays), ...extra }).split('\u0000')
  return (
    <>
      {before}
      <button type="button" className="pm-link" onClick={onPick}>{name}</button>
      {after}
    </>
  )
}

/** 补上的一项写什么：补回历史版本、补上缺的内容；不认识的种类写通用说明带原文代码。 */
function filledText(t: Translate, run: DreamsRunReport, f: Filled | Proposal): string {
  const name = nameOf(t, run, f.memoryId)
  return f.kind === 'recovered' ? t('dreams.drill.recovered', { name })
    : f.kind === 'refine' ? t('dreams.drill.refine', { name })
      : t('dreams.drill.filledOther', { name, code: f.kind })
}

/** 会话结果 → 文案；不认识的写「没读完」带原文代码。 */
function sessionStateText(t: Translate, s: NonNullable<DreamsRunReport['review']>['sessions'][number], items: readonly ReviewItem[]): ReactNode {
  const count = (action: string) => formatNumber(items.filter(i => i.sessionId === s.sessionId && i.action === action).length)
  switch (s.state) {
    case 'reviewed': return t('dreams.review.state.reviewed', { seq: formatNumber(s.throughSeq ?? 0), a: count('created'), b: count('corroborated'), c: count('handed') })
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
    case 'already-anchored': return t('dreams.review.item.alreadyAnchored', { name: itemName(t, run, item) })
    case 'skipped': {
      // 跳过的原因用运行跳过那一行的同一套句子；回看补记这一步不是体检，按原因码归组
      const reason = item.reason ?? ''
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
.pm-dreams-undo-tail { display: flex; justify-content: flex-end; }
.pm-dreams-run-body > .pm-dreams-more { align-self: flex-start; }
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
.pm-dreams-blocked { display: flex; align-items: flex-start; gap: 8px; padding-left: 12px; }
.pm-dreams-blocked .pm-marker { margin-top: 5px; }
.pm-dreams-details { display: flex; flex-direction: column; gap: 6px; padding-left: 12px; }
.pm-dreams-diff { display: flex; flex-direction: column; gap: 2px; }
.pm-dreams-diff-field { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }
`
