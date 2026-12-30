/**
 * 梦境会话里提交计划那一步的卡片：
 * - 收下的：先写结论和计划概要（取自提交的参数），执行后换成和记忆页「运行记录」同一份的报告。放在那一轮的末尾，宿主收起工具调用时照样看得到。
 * - 没采用的：逐条写原因。它只看这次调用的结果，后面再交的不影响它。
 */
import { useMemo, type ReactNode } from 'react'
import type { DreamSubmission } from '../../../../src/gui/contract.ts'
import { rejectedLine } from '../../../dreams/Investigation.tsx'
import { reportOfSession, useDreamsReport } from '../../../dreams/report.ts'
import { RunList } from '../../../dreams/RunReport.tsx'
import { isViewLoading, useGateway, type BorrowedSession } from '../../../gateway.ts'
import { formatNumber, useT, type Translate } from '../../../i18n.tsx'
import type { LocaleKey } from '../../../locales.ts'
import { ALL_SCOPE, type NavStore, type NavTarget } from '../../../nav.ts'
import { maskCard } from './command-summary.ts'
import { parseArgs } from './tool-summary.ts'

/** 计划概要里各种改动的说法，按这个顺序写。 */
const PLAN_KEYS: ReadonlyArray<[action: string, key: LocaleKey]> = [
  ['refine', 'chat.dream.plan.refine'], ['correct', 'chat.dream.plan.correct'], ['create', 'chat.dream.plan.create'], ['corroborate', 'chat.dream.plan.corroborate'],
  ['suggest-merge', 'chat.dream.plan.merge'], ['suggest-promote', 'chat.dream.plan.promote'], ['keep', 'chat.dream.plan.keep'],
]

/** 提交的参数是模型写的，被退回的那次形状可能不对，逐项宽松地读。 */
function planOf(argsRaw: string | undefined): { note: string; actions: string[] } {
  const args = parseArgs(argsRaw)
  return {
    note: typeof args?.note === 'string' ? maskCard(args.note) : '',
    actions: (Array.isArray(args?.items) ? args.items : []).map((item: { action?: unknown } | null) => String(item?.action)),
  }
}

function planText(t: Translate, actions: readonly string[]): string {
  const parts = PLAN_KEYS.map(([action, key]) => ({ key, n: actions.filter(a => a === action).length })).filter(({ n }) => n > 0).map(({ key, n }) => t(key, { n: formatNumber(n) }))
  return parts.length === 0 ? t('chat.dream.plan.none') : t('chat.dream.plan', { items: parts.join(t('dreams.runs.summary.sep')) })
}

export interface DreamResultProps {
  sessionId: string
  argsRaw: string | undefined
  nav: NavStore
  now: number
  /** 打开记忆页（入口先写导航目标再切面板）。 */
  openPage: (target: NavTarget) => void
}

export function DreamSubmitCard({ submission, ...result }: DreamResultProps & { submission: DreamSubmission }) {
  return submission.status === 'submitted' ? <DreamResultCard {...result} /> : <Rejected errors={submission.errors} argsRaw={result.argsRaw} />
}

export function DreamResultCard({ sessionId, argsRaw, nav, now, openPage }: DreamResultProps) {
  const t = useT()
  const plan = useMemo(() => planOf(argsRaw), [argsRaw])
  const gateway = useGateway()
  const session = useMemo<BorrowedSession>(() => ({ kind: 'ready', sessionId, cwd: undefined }), [sessionId])
  // 和记忆页同一套重取时机：三个视图任一重写就重取。刚挂上时它们先后读到，等都有了着落再取，免得白取几次
  const views = [gateway.useView(session, 'checkups'), gateway.useView(session, 'pending'), gateway.useView(session, 'library')]
  const { load, reload } = useDreamsReport(session, ALL_SCOPE, views.map(view => (view.status === 'ready' ? view.data.generatedAt : undefined)).join('|'), !views.some(isViewLoading))
  const found = load.kind === 'ready' ? reportOfSession(load.report, sessionId) : undefined
  const isDone = found !== undefined && found.state !== 'running' && found.state !== 'submitted'
  const title = t(isDone ? 'chat.dream.done' : found !== undefined ? 'chat.dream.waiting' : 'chat.dream.submitted')
  return (
    <Card title={title}>
      {/* 一直留着，标题换掉时读屏才会播报 */}
      <span className="pm-sr-only" role="status">{title}</span>
      {isDone
        ? (
          <div className="pm-module-block">
            <RunList
              scope={found.scope} session={session} nav={nav} load={{ kind: 'ready', report: found.report }} isOff={false} now={now} currentSessionId={sessionId}
              onChanged={reload} onShowDrafts={() => { openPage({ view: 'todo', scope: found.scope, level: 'advice' }) }}
            />
          </div>
        )
        : (
          <>
            {plan.note !== '' ? <span className="pm-dreams-row-text pm-dreams-plain">{plan.note}</span> : null}
            <p className="pm-saved-note">{planText(t, plan.actions)}</p>
            <p className="pm-saved-note">
              {t(found !== undefined ? 'chat.dream.waiting.note' : load.kind === 'loading' ? 'chat.dream.submitted.loading' : 'chat.dream.submitted.unreadable')}
            </p>
          </>
        )}
    </Card>
  )
}

function Rejected({ errors, argsRaw }: { errors: Extract<DreamSubmission, { status: 'rejected' }>['errors']; argsRaw: string | undefined }) {
  const t = useT()
  const { actions } = useMemo(() => planOf(argsRaw), [argsRaw])
  return (
    <Card title={t('chat.dream.rejected')}>
      <p className="pm-saved-note">{t('chat.dream.rejected.note')}</p>
      <ul className="pm-dreams-rows">
        {errors.map(({ code, index }, i) => {
          const action = index === undefined ? undefined : actions[index]
          const { head, reason } = rejectedLine(t, action ?? '', code)
          return (
            <li key={i} className="pm-dreams-row">
              {action !== undefined ? <span className="pm-dreams-row-text">{head}</span> : null}
              <p className="pm-dreams-row-sub">{reason}</p>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="pm-saved pm-dream-card" aria-label={title}>
      <h3 className="pm-saved-title">{title}</h3>
      {children}
    </section>
  )
}

/** 宿主 0.4.0-rc.1 起，一轮末尾的容器不让选文字，卡片里的结论和正文要能选、能复制。 */
export const dreamSubmitCardCss = `
.pm-dream-card { -webkit-user-select: text; user-select: text; }
.pm-dream-card button { -webkit-user-select: none; user-select: none; }
`
