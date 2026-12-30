/**
 * 运行记录里梦境开会话查看的那部分：
 * - Conclusion：最前面的结论，每场会话一段（不止一场时写第几场），下面「查看过程」打开那场会话；已归档的是「恢复并打开」，
 *   宿主不能取消归档的只写会话已归档，会话已删的写会话已删除。没有全部做完的，结论下面写停在哪一步。没能用单独的会话、改在后台整理的写一行说明。
 * - Findings：「建议」「看过，不用改」「没有采用的改动」三节，有内容才出现，前两节默认展开。建议在没开会话的运行里也会有。
 * 状态、原因、动作都是开放取值，不认识的写通用说法，不带代码。
 */
import { useId, useState, type ReactNode } from 'react'
import type { DreamsRunReport } from '../../src/gui/contract.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { useExit, type NavStore } from '../nav.ts'
import { Icon } from '../ui/Icon.tsx'
import { nameOf } from './names.ts'

type Investigation = NonNullable<DreamsRunReport['investigation']>
type Session = Investigation['sessions'][number]
type Suggestion = NonNullable<DreamsRunReport['suggestions']>[number]

const STOPS: Readonly<Record<string, LocaleKey>> = {
  'unsubmitted': 'dreams.investigation.stop.unsubmitted',
  'limit': 'dreams.investigation.stop.limit',
  'rejected': 'dreams.investigation.stop.rejected',
  'submitted': 'dreams.investigation.stop.submitted',
  'user': 'dreams.investigation.stop.user',
  'model-error': 'dreams.investigation.stop.model',
}

/** 停在哪一步；做完了的不用写。 */
function stateKey(s: Session): LocaleKey | undefined {
  switch (s.state) {
    case 'executed': return undefined
    case 'running': return 'dreams.investigation.state.running'
    case 'submitted': return 'dreams.investigation.state.submitted'
    case 'stopped': return STOPS[s.reason ?? ''] ?? 'dreams.investigation.stop.other'
    default: return 'dreams.investigation.state.unknown'
  }
}

/** currentSessionId 是用户正看着的那场会话，那一场不出打开它的入口。 */
export function Conclusion({ investigation: { sessions, fallback }, nav, currentSessionId }: { investigation: Investigation; nav: NavStore; currentSessionId?: string | undefined }) {
  const t = useT()
  const id = useId()
  return (
    <>
      {sessions.map((s, i) => {
        const state = stateKey(s)
        const status = state === undefined ? undefined : t(state)
        const text = s.note || status
        const batchId = sessions.length > 1 ? `${id}-${i}` : undefined
        return (
          <div key={s.sessionId} className="pm-dreams-sessions">
            {batchId !== undefined ? <p id={batchId} className="pm-dreams-diff-field">{t('dreams.investigation.batch', { n: formatNumber(i + 1) })}</p> : null}
            {text !== undefined ? <span className="pm-dreams-row-text pm-dreams-plain">{text}</span> : null}
            {status !== undefined && status !== text ? <p className="pm-dreams-note">{status}</p> : null}
            {s.sessionId === currentSessionId ? null : <SessionEntry session={s} nav={nav} describedBy={batchId} />}
          </div>
        )
      })}
      {fallback !== undefined ? <p className="pm-dreams-note">{t(fallback === 'weekly-limit' ? 'dreams.investigation.fallback.weekly' : 'dreams.investigation.fallback')}</p> : null}
    </>
  )
}

/** describedBy 是几场会话时「第 N 场会话」那一行，读屏靠它分清几个同名的按钮。 */
function SessionEntry({ session: s, nav, describedBy }: { session: Session; nav: NavStore; describedBy: string | undefined }) {
  const t = useT()
  const open = useExit(nav, 'session')
  const restore = useExit(nav, 'archivedSession')
  const [isFailed, setFailed] = useState(false)
  if (s.isGone === true) return <p className="pm-dreams-note">{t('dreams.investigation.gone')}</p>
  if (s.isArchived !== true) {
    return open === undefined ? null : <button type="button" className="pm-link pm-dreams-more" aria-describedby={describedBy} onClick={() => { open(s.sessionId) }}>{t('dreams.investigation.open')}</button>
  }
  if (restore === undefined) return <p className="pm-dreams-note">{t('dreams.investigation.archived')}</p>
  return (
    <>
      <button type="button" className="pm-link pm-dreams-more" aria-describedby={describedBy} onClick={() => { setFailed(false); restore(s.sessionId).catch(() => { setFailed(true) }) }}>
        {t('dreams.investigation.unarchive')}
      </button>
      {isFailed ? <p className="pm-pending-error" role="alert">{t('dreams.investigation.unarchiveFailed')}</p> : null}
    </>
  )
}

const REJECTED_ACTIONS: Readonly<Record<string, LocaleKey>> = {
  'keep': 'dreams.rejected.action.keep',
  'refine': 'dreams.rejected.action.refine',
  'correct': 'dreams.rejected.action.correct',
  'suggest-merge': 'dreams.rejected.action.merge',
  'create': 'dreams.rejected.action.create',
  'corroborate': 'dreams.rejected.action.corroborate',
  'suggest-promote': 'dreams.rejected.action.promote',
}

/** 退回的原因代码（src/governance/investigation.ts 的 SubmissionError）。上锁、疑似密钥、到上限和运行中跳过的说法相同。 */
const REJECTED_REASONS: Readonly<Record<string, LocaleKey>> = {
  'malformed': 'dreams.rejected.reason.malformed',
  'unknown-ref': 'dreams.rejected.reason.unknownRef',
  'evidence-missing': 'dreams.rejected.reason.noEvidence',
  'not-read': 'dreams.rejected.reason.notRead',
  'out-of-scope': 'dreams.rejected.reason.outOfScope',
  'duplicate-target': 'dreams.rejected.reason.duplicate',
  'evidence-elsewhere': 'dreams.rejected.reason.elsewhere',
  'cross-session': 'dreams.rejected.reason.crossSession',
  'review-off': 'dreams.rejected.reason.reviewOff',
  'records-off': 'dreams.rejected.reason.recordsOff',
  'locked': 'dreams.runs.skipped.reason.locked',
  'held': 'dreams.rejected.reason.held',
  'text-unusable': 'dreams.rejected.reason.text',
  'has-secret': 'dreams.runs.skipped.reason.secret',
  'undone-before': 'dreams.rejected.reason.undone',
  'handled-before': 'dreams.rejected.reason.handled',
  'proposed-before': 'dreams.rejected.reason.proposed',
  'quota': 'dreams.runs.skipped.reason.quota',
  // 下面几种在计划收下之后、逐项写入时才出现
  'basis-changed': 'dreams.runs.skipped.reason.changed', 'candidates-changed': 'dreams.runs.skipped.reason.changed',
  'candidates-unreadable': 'dreams.runs.skipped.reason.unreadable', 'review-unknown': 'dreams.runs.skipped.reason.unreadable',
  'log-unreadable': 'dreams.runs.skipped.reason.unreadable', 'history-unreadable': 'dreams.runs.skipped.reason.unreadable',
  'archived': 'dreams.rejected.reason.chat', 'archive-unknown': 'dreams.rejected.reason.chat', 'session-gone': 'dreams.rejected.reason.chat',
  'sessions-unlisted': 'dreams.rejected.reason.chat', 'no-review': 'dreams.rejected.reason.chat', 'no-review-unknown': 'dreams.rejected.reason.chat',
  'yielded': 'dreams.rejected.reason.yielded',
  // 一对矛盾核实后没把握，原来的矛盾卡还在
  'pair-mismatch': 'dreams.rejected.reason.unsure', 'not-same-dimension': 'dreams.rejected.reason.unsure', 'change-unclear': 'dreams.rejected.reason.unsure',
  'not-a-change': 'dreams.rejected.reason.unsure', 'evidence-unknown-ref': 'dreams.rejected.reason.unsure', 'evidence-not-qualified': 'dreams.rejected.reason.unsure',
  'both-user-unclear': 'dreams.rejected.reason.unsure', 'order-unclear': 'dreams.rejected.reason.unsure',
}

/** 一条没有采用的改动：是哪一种改动、为什么。name 是动到的记忆，不知道是哪条时不给。 */
export function rejectedLine(t: Translate, action: string, code: string, name?: string): { head: string; reason: string } {
  return {
    head: t(REJECTED_ACTIONS[action] ?? 'dreams.rejected.action.other', { name: name ?? t(action === 'suggest-merge' ? 'dreams.rejected.someMemories' : 'dreams.rejected.someMemory') }),
    reason: t(REJECTED_REASONS[code] ?? 'dreams.rejected.reason.other'),
  }
}

/** 建议里的动作：合并、提升为全局，不认识的写整理。 */
const suggestionKey = (kind: string): LocaleKey =>
  (kind === 'merge' ? 'dreams.suggestions.merge' : kind === 'promote' ? 'dreams.suggestions.promote' : 'dreams.suggestions.other')

/** 每条建议的原因：梦境写的理由，有重要记忆，合并会漏掉什么。没有的不写。 */
function suggestionLines(t: Translate, s: Suggestion): string[] {
  const why = s.cause === 'important' ? t('dreams.suggestions.important')
    : s.cause !== 'lost-content' ? undefined
      : s.missing === undefined ? t('dreams.suggestions.lost')
        : t('dreams.suggestions.lost.items', { items: s.missing.map(text => t('dreams.quoted', { text })).join(t('dreams.effect.sep')) })
  return [s.reason, why].filter(line => line !== undefined)
}

export function Findings({ run }: { run: DreamsRunReport }) {
  const t = useT()
  const quoted = (id: string) => t('dreams.quoted', { text: nameOf(t, run, id) })
  const kept = run.investigation?.kept ?? []
  /** 一对矛盾写两条的名称；没带是哪两条的写一对矛盾的记忆。 */
  const keptHead = ({ memoryId, memoryIds }: Investigation['kept'][number]) => {
    if (memoryId !== undefined) return quoted(memoryId)
    return memoryIds === undefined ? t('dreams.kept.pair') : t('dreams.kept.both', { a: nameOf(t, run, memoryIds[0]), b: nameOf(t, run, memoryIds[1]) })
  }
  const rejected = run.investigation?.rejected ?? []
  return (
    <>
      <Section
        title={t('dreams.suggestions.title')} note={t('dreams.suggestions.note')} isOpenAtFirst
        items={(run.suggestions ?? []).map(s => ({ head: t(suggestionKey(s.kind), { names: s.memoryIds.map(quoted).join(t('dreams.effect.sep')) }), lines: suggestionLines(t, s) }))}
      />
      <Section
        title={t('dreams.kept.title')} isOpenAtFirst
        items={kept.map(k => ({ head: keptHead(k), lines: [k.reason] }))}
      />
      <Section
        title={t('dreams.rejected.title')}
        items={rejected.map((r) => {
          const { head, reason } = rejectedLine(t, r.action, r.reason, r.memoryId === undefined ? undefined : quoted(r.memoryId))
          return { head, lines: [reason] }
        })}
      />
    </>
  )
}

/** 一节：折叠标题、可选的一句说明和逐条清单，一条一行说法加下面的理由。没有内容就不出现。 */
function Section({ title, note, items, isOpenAtFirst = false }: {
  title: string
  note?: string
  items: ReadonlyArray<{ head: ReactNode; lines: readonly string[] }>
  isOpenAtFirst?: boolean
}) {
  const [isOpen, setOpen] = useState(isOpenAtFirst)
  const id = useId()
  if (items.length === 0) return null
  return (
    <div className="pm-dreams-sessions">
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {title}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen
        ? (
          <>
            {note !== undefined ? <p className="pm-dreams-note">{note}</p> : null}
            <ul id={id} className="pm-dreams-rows pm-dreams-session-items">
              {items.map((item, i) => (
                <li key={i} className="pm-dreams-row">
                  <span className="pm-dreams-row-text">{item.head}</span>
                  {item.lines.map((line, j) => <p key={j} className="pm-dreams-row-sub">{line}</p>)}
                </li>
              ))}
            </ul>
          </>
        )
        : null}
    </div>
  )
}
