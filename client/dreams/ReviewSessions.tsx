/**
 * 回看补记读哪些会话（只在项目）：梦境菜单「回看补记」一节里的「选择读哪些会话」打开的弹层。
 * 上面写总数和不回看数、清单的说明、一句官方会话工具不认这份清单（不管它开没开都写），下面全选行和每个会话一行复选框（勾上 = 不回看）。
 * 清单读不出（会话列表、存档状态、「不回看」清单任一读不到，或命令没做成）时只写原因，不画清单和复选框。
 * 勾一个立即发 mark-no-review，回来后重取清单、以清单为准；有没改成的写几个。补记关着时照常能勾（标记同样管下钻和对话原文记录库）。
 * 「全部不回看」按命令上限一批一批顺序发，没改成的累计，全部发完再重取清单。
 * 连接断了、结果不明的那一批不算没改成，另写一句中性说法；重取的清单读不出时这句照写，下一次勾选发出时收起。
 */
import { useEffect, useState } from 'react'
import type { ReviewSessions as ReviewSessionsData } from '../../src/gui/contract.ts'
import { isOutcomeUnknown } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT } from '../i18n.tsx'
import { Button } from '../ui/Button.tsx'
import { Dialog } from '../settings/controls.tsx'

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

export function ReviewSessions({ workspacePath, session, reviewState, onClose }: {
  workspacePath: string
  onClose: () => void
  session: BorrowedSession
  /** 补记此刻的显示值：关着时说明前加一句；读不到（unknown）时不说开关。 */
  reviewState: 'on' | 'off' | 'unknown'
}) {
  const t = useT()
  const gateway = useGateway()
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [nonce, setNonce] = useState(0)
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set())
  const [failedCount, setFailedCount] = useState(0)
  const [isUnknown, setUnknown] = useState(false)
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
    setUnknown(false)
    let failed = 0
    let hasUnknown = false
    for (let i = 0; i < ids.length; i += MAX_BATCH) {
      const batch = ids.slice(i, i + MAX_BATCH)
      const r = await gateway.execute(sessionId, { cmd: 'mark-no-review', sessionIds: batch, isMarked })
      if (isOutcomeUnknown(r)) hasUnknown = true
      else failed += r.ok ? r.noReview?.failed.length ?? 0 : batch.length
    }
    setFailedCount(failed)
    setUnknown(hasUnknown)
    setSending((prev) => { const next = new Set(prev); for (const id of ids) next.delete(id); return next })
    setNonce(n => n + 1)
  }

  const sessions = load.kind === 'ok' ? load.sessions : []
  const marked = sessions.filter(s => s.isMarked).length
  const unmarked = sessions.filter(s => !s.isMarked).map(s => s.sessionId)
  const title = (s: (typeof sessions)[number]) => s.title ?? t('dreams.review.untitled', { id: s.sessionId.slice(0, 8) })
  const unknownLine = isUnknown ? <p className="pm-pending-error" role="status">{t('command.outcomeUnknown')}</p> : null
  return (
    <Dialog
      title={t('dreams.sessions.title')}
      closeLabel={t('dreams.sessions.close')}
      onClose={onClose}
      footer={<Button variant="primary" size="sm" onClick={onClose}>{t('dreams.sessions.done')}</Button>}
    >
      {load.kind === 'loading' ? <p className="pm-tab-message" role="status">{t('dreams.sessions.loading')}</p> : null}
      {load.kind === 'unreadable'
        ? (
          <div className="pm-dreams-sessions-off">
            <p className="pm-dreams-note">{t(UNREADABLE_TEXT[load.state])}</p>
            {load.state === 'failed' ? <Button variant="ghost" size="sm" onClick={() => { setLoad({ kind: 'loading' }); setNonce(n => n + 1) }}>{t('dreams.sessions.retry')}</Button> : null}
            {unknownLine}
          </div>
        )
        : null}
      {load.kind === 'ok'
        ? (
          <>
            <div className="pm-dreams-sessions-head">
              <p className="pm-dreams-sessions-count">{t('dreams.sessions.count', { n: formatNumber(sessions.length), m: formatNumber(marked) })}</p>
              <p className="pm-dreams-note">{reviewState === 'off' ? `${t('dreams.sessions.reviewOff')}${t('dreams.sessions.note')}` : t('dreams.sessions.note')}</p>
              <p className="pm-dreams-note">{t('dreams.sessions.hostToolsNote')}</p>
            </div>
            {failedCount > 0 ? <p className="pm-pending-error" role="status">{t('dreams.sessions.partial', { n: formatNumber(failedCount) })}</p> : null}
            {unknownLine}
            {sessions.length === 0
              ? <p className="pm-tab-message">{t('dreams.sessions.empty')}</p>
              : (
                <ul className="pm-dreams-rows pm-dreams-session-list">
                  <li className="pm-dreams-session-row pm-dreams-session-row--all">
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
    </Dialog>
  )
}

export const reviewSessionsCss = `
.pm-dreams-sessions-head { display: flex; flex-direction: column; gap: 4px; }
.pm-dreams-sessions-count { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-dreams-session-list { gap: 0; }
.pm-dreams-session-row { padding: 6px 0; border-top: .5px solid var(--pm-line); }
.pm-dreams-session-row--all { border-top: 0; }
.pm-dreams-sessions-off { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pm-dreams-session-row label { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); cursor: pointer; }
.pm-dreams-session-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`
