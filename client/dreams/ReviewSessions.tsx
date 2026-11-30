/**
 * 回看补记读哪些会话（只在项目）：默认收起，标题写总数和不回看数。展开后说明一句、全选行、每个会话一行复选框（勾上 = 不回看）。
 * 清单读不出（会话列表、存档状态、「不回看」清单任一读不到，或命令没做成）时只写原因，不画清单和复选框。
 * 勾一个立即发 mark-no-review，回来后重取清单、以清单为准；有没改成的写几个。补记关着时照常能勾（标记同样管下钻和对话记录）。
 * 「全部不回看」按命令上限一批一批顺序发，没改成的累计，全部发完再重取清单。
 */
import { useEffect, useId, useState } from 'react'
import type { ReviewSessions as ReviewSessionsData } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT } from '../i18n.tsx'
import { Button } from '../ui/Button.tsx'

/** mark-no-review 一次最多几个会话（契约上限）。 */
const MAX_BATCH = 500

type Load = { kind: 'loading' } | { kind: 'ok'; sessions: NonNullable<ReviewSessionsData['sessions']> } | { kind: 'unreadable'; state: ReviewSessionsData['state'] | 'failed' }

const UNREADABLE_TEXT = {
  'sessions-unlisted': 'dreams.sessions.unlisted',
  'archive-unknown': 'dreams.sessions.archiveUnknown',
  'no-review-unknown': 'dreams.sessions.noReviewUnknown',
  'failed': 'dreams.sessions.unlisted',
  'ok': 'dreams.sessions.unlisted',
} as const

export function ReviewSessions({ workspacePath, session, reviewState }: {
  workspacePath: string
  session: BorrowedSession
  /** 补记此刻的显示值：关着时说明前加一句；读不到（unknown）时不说开关。 */
  reviewState: 'on' | 'off' | 'unknown'
}) {
  const t = useT()
  const gateway = useGateway()
  const listId = useId()
  const [isOpen, setOpen] = useState(false)
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [nonce, setNonce] = useState(0)
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set())
  const [failedCount, setFailedCount] = useState(0)
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  useEffect(() => {
    if (sessionId === undefined) return
    let isCurrent = true
    void gateway.execute(sessionId, { cmd: 'list-review-sessions', scope: { kind: 'workspace', workspacePath } }).then((r) => {
      if (!isCurrent) return
      const data = r.ok ? r.reviewSessions : undefined
      setLoad(data?.state === 'ok' && data.sessions !== undefined ? { kind: 'ok', sessions: data.sessions } : { kind: 'unreadable', state: data?.state ?? 'failed' })
    })
    return () => { isCurrent = false }
  }, [sessionId, workspacePath, nonce])

  const mark = async (ids: readonly string[], isMarked: boolean) => {
    if (sessionId === undefined || ids.length === 0) return
    setSending(prev => new Set([...prev, ...ids]))
    let failed = 0
    for (let i = 0; i < ids.length; i += MAX_BATCH) {
      const batch = ids.slice(i, i + MAX_BATCH)
      const r = await gateway.execute(sessionId, { cmd: 'mark-no-review', sessionIds: batch, isMarked })
      failed += r.ok ? r.noReview?.failed.length ?? 0 : batch.length
    }
    setFailedCount(failed)
    setSending((prev) => { const next = new Set(prev); for (const id of ids) next.delete(id); return next })
    setNonce(n => n + 1)
  }

  const sessions = load.kind === 'ok' ? load.sessions : []
  const marked = sessions.filter(s => s.isMarked).length
  const unmarked = sessions.filter(s => !s.isMarked).map(s => s.sessionId)
  const title = (s: (typeof sessions)[number]) => s.title ?? t('dreams.review.untitled', { id: s.sessionId.slice(0, 8) })
  return (
    <section className="pm-dreams-block" aria-label={t('dreams.sessions.title')}>
      <button type="button" className="pm-dreams-run-toggle" aria-expanded={isOpen} aria-controls={isOpen ? listId : undefined} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.sessions.title')}
        {load.kind === 'ok' ? t('dreams.sessions.count', { n: formatNumber(sessions.length), m: formatNumber(marked) }) : ''}
      </button>
      {isOpen
        ? (
          <div id={listId} className="pm-dreams-sessions">
            {load.kind === 'loading' ? <p className="pm-tab-message" role="status">{t('dreams.sessions.loading')}</p> : null}
            {load.kind === 'unreadable'
              ? (
                <div className="pm-dreams-sessions-off">
                  <p className="pm-dreams-note">{t(UNREADABLE_TEXT[load.state])}</p>
                  {load.state === 'failed' ? <Button variant="ghost" size="sm" onClick={() => { setLoad({ kind: 'loading' }); setNonce(n => n + 1) }}>{t('dreams.sessions.retry')}</Button> : null}
                </div>
              )
              : null}
            {load.kind === 'ok'
              ? (
                <>
                  <p className="pm-dreams-note">{reviewState === 'off' ? `${t('dreams.sessions.reviewOff')}${t('dreams.sessions.note')}` : t('dreams.sessions.note')}</p>
                  {failedCount > 0 ? <p className="pm-pending-error" role="status">{t('dreams.sessions.partial', { n: formatNumber(failedCount) })}</p> : null}
                  {sessions.length === 0
                    ? <p className="pm-tab-message">{t('dreams.sessions.empty')}</p>
                    : (
                      <ul className="pm-dreams-rows">
                        <li className="pm-dreams-session-row">
                          <label>
                            <input
                              type="checkbox"
                              checked={unmarked.length === 0}
                              disabled={unmarked.length === 0 || unmarked.some(id => sending.has(id))}
                              onChange={() => { void mark(unmarked, true) }}
                            />
                            <span>{t('dreams.sessions.selectAll')}</span>
                          </label>
                        </li>
                        {sessions.map(s => (
                          <li key={s.sessionId} className="pm-dreams-session-row">
                            <label title={title(s)}>
                              <input
                                type="checkbox"
                                aria-label={t('dreams.sessions.mark', { title: title(s) })}
                                checked={s.isMarked}
                                disabled={sending.has(s.sessionId)}
                                onChange={() => { void mark([s.sessionId], !s.isMarked) }}
                              />
                              <span className="pm-dreams-session-title">{title(s)}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                </>
              )
              : null}
          </div>
        )
        : null}
    </section>
  )
}

export const reviewSessionsCss = `
.pm-dreams-sessions { display: flex; flex-direction: column; gap: 8px; padding-left: 12px; }
.pm-dreams-sessions-off { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pm-dreams-session-row label { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); cursor: pointer; }
.pm-dreams-session-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`
