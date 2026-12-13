/**
 * 「几个项目另有规定」卡：一条全局记忆在两个以上项目里另有规定，请用户看看它还适不适合当全局默认。只告知：
 * 主按钮「去改这条记忆」去记忆查看的全局列表定位这一行（不发命令），次按钮「保留」直接生效、能撤销。
 * 排法沿用建议关注一档的卡：标题、标题下一句、全局记忆卡、项目列表和原话时点、说明、按钮行。
 */
import { useState } from 'react'
import type { DefaultProjectView } from '../../src/gui/contract.ts'
import { formatNumber, useT } from '../i18n.tsx'
import { baseName } from '../path.ts'
import { AdviceNote } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import { Card, keepStaleAs, MemoryOf, TierDismiss, titleOf, useCardAction, type CardProps } from './cards.tsx'
import { PlanBlock } from './unified.tsx'

/** 项目多时先露几个，其余收起。 */
const PROJECTS_SHOWN = 3

/** 项目的显示顺序：按显示名（路径最后一段），同名再按路径。 */
function byDisplayName(a: DefaultProjectView, b: DefaultProjectView): number {
  const [x, y] = [baseName(a.workspace), baseName(b.workspace)]
  return x !== y ? (x < y ? -1 : 1) : a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : 0
}

export function GlobalDefaultCard({ item, session, now, typeLabel, onDone, onEdit }: CardProps<'global-default'> & {
  /** 「去改这条记忆」：去记忆查看的全局列表、定位到这条。 */
  onEdit: (memoryId: string) => void
}) {
  const t = useT()
  const action = useCardAction(session, {
    onOk: (result) => { if (result.keepId !== undefined) onDone({ kind: 'kept-default', keepId: result.keepId }) },
    // 正被别处处理（claimed）：原因留在这张卡的按钮行下面，卡和按钮照旧
    onFailed: keepStaleAs,
  })
  const n = formatNumber(item.projects.length)
  return (
    <Card
      title={titleOf(item, t, session)}
      aside={(
        <TierDismiss
          unavailable={action.unavailable}
          onClick={() => {
            // 视图里的记忆卡都带 digest；类型上可缺，缺了发空串，服务端按版本对不上回 stale
            const base = { updatedAt: item.memory.updatedAt, digest: item.memory.digest ?? '' }
            action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict: 'dismiss', keep: { cardFingerprint: item.cardFingerprint, base } })
          }}
        />
      )}
    >
      <MemoryOf session={session} memory={item.memory} now={now} typeLabel={typeLabel} collapsible />
      <Projects projects={item.projects} />
      <PlanBlock suggestion={t('pending.globalDefault.lead', { n })} />
      <AdviceNote label="note">{t('pending.globalDefault.note')}</AdviceNote>
      <div className="pm-pending-actions">
        <Button variant="primary" unavailable={action.unavailable} onClick={() => { onEdit(item.memory.id) }}>{t('pending.globalDefault.edit')}</Button>
      </div>
      {action.feedback}
    </Card>
  )
}

/** 项目列表：标题写全数，超过 3 个先露前 3 个，展开状态不记；下面一句原话的时点。 */
function Projects({ projects }: { projects: readonly DefaultProjectView[] }) {
  const t = useT()
  const [isExpanded, setExpanded] = useState(false)
  const sorted = [...projects].sort(byDisplayName)
  const hidden = sorted.length - PROJECTS_SHOWN
  const shown = isExpanded || hidden <= 0 ? sorted : sorted.slice(0, PROJECTS_SHOWN)
  return (
    <div className="pm-gd">
      <p className="pm-finding-label">{t('pending.globalDefault.listLabel', { n: formatNumber(sorted.length) })}</p>
      <ul className="pm-gd-list">
        {shown.map(p => (
          <li key={p.workspace} className="pm-gd-row">
            <span className="pm-gd-name" title={p.workspace}>{baseName(p.workspace)}</span>
            <span className="pm-gd-what">
              {p.counterparts.map((c, i) => <Counterpart key={i} counterpart={c} />)}
              {p.moreCount > 0 ? <span className="pm-gd-extra">{t('pending.globalDefault.moreHere', { n: formatNumber(p.moreCount) })}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0
        ? (
          <button type="button" className="pm-link pm-gd-more" aria-expanded={isExpanded} onClick={() => { setExpanded(!isExpanded) }}>
            {isExpanded ? t('pending.globalDefault.less') : t('pending.globalDefault.moreProjects', { n: formatNumber(hidden) })}
            <Icon name={isExpanded ? 'chevronUp' : 'chevronDown'} size={12} />
          </button>
        )
        : null}
      <p className="pm-pending-hint">{t('pending.globalDefault.snapshot')}</p>
    </div>
  )
}

/** 一处规定：规则写文件名（悬停看完整显示路径），项目记忆写「项目记忆」；有原话时出处后跟冒号和原话，没有只写出处。 */
function Counterpart({ counterpart: c }: { counterpart: DefaultProjectView['counterparts'][number] }) {
  const t = useT()
  const source = c.kind === 'rule' ? baseName(c.file) : t('pending.globalDefault.projectMemory')
  const title = c.kind === 'rule' ? c.file : undefined
  return c.quote === ''
    ? <span><span className="pm-gd-src" title={title}>{source}</span></span>
    : <span><span className="pm-gd-src" title={title}>{t('pending.globalDefault.quoted', { source })}</span>{c.quote}</span>
}

export const globalDefaultCss = `
.pm-gd { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
/* 项目名完整显示（差别常在末尾）：名字一列按最长的名字走、最宽四成，超过就在列内换行；各行共用这一列，原话左边对齐 */
.pm-gd-list { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 6px 12px; margin: 0; padding: 0; list-style: none; }
.pm-gd-row { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; gap: 2px 12px; font-size: 12px; line-height: 1.5; }
.pm-gd-name { min-width: 0; overflow-wrap: anywhere; font-weight: 600; color: var(--pm-text); }
.pm-gd-what { display: flex; flex-direction: column; gap: 2px; min-width: 0; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-gd-src, .pm-gd-extra { color: var(--pm-text-2); }
.pm-gd-more { display: inline-flex; align-items: center; gap: 2px; align-self: flex-start; font-size: 12px; }
/* 窄宽度：项目名一行，规定在下 */
@container pm-main (max-width: 480px) { .pm-gd-list { grid-template-columns: minmax(0, 1fr); } }
`
