/**
 * 「重要、等你定」：记忆梦境核实过、但因为改的是重要记忆或有一条锁定而没有直接处理的一对，交给用户定。
 * 外壳同横向冲突（琥珀圆点、A / B 两张记忆卡），标题下写没有直接处理的原因和条目摘要。
 * 有方案时记忆下面是方案块（同建议块的样子），按钮只有「采纳方案」和「其他处理」，后者展开直接裁决（不调模型）；
 * 没有方案时直接给裁决。能用哪些裁决只看服务端给的 verdicts，界面不自己推；按钮的样子和确认沿用原来那种发现的卡：
 * 原是冲突的，保留一方、确实不冲突、记成例外先原位确认，并成版本走选择面板；原是漏记的变化的，确实不冲突直接发。
 * 「忽略这条发现」是文字次操作，先原位确认。方案和摘录的文字都按纯文本显示。
 */
import { useState, type ReactNode } from 'react'
import type { MemoryCard as MemoryCardData, ResolveVerdict } from '../../src/gui/contract.ts'
import { useT } from '../i18n.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { ConflictRuling } from '../ui/ConflictRuling.tsx'
import { SecretDeleteConfirm, SoftDeleteConfirm } from '../command/confirm.tsx'
import { newerOf, projectNameOf, resolvedTo, ScopeChips, titleOf, useCardAction, type CardProps } from './cards.tsx'
import { ChoicePanel } from './choice.tsx'

type Props = CardProps<'important-pending'>
type Proposal = NonNullable<Props['item']['proposal']>

/** 来由句：按没有直接处理的原因。 */
const CAUSE_NOTE = { important: 'pending.held.cause.important', locked: 'pending.held.cause.locked' } as const

export function ImportantPendingCard({ item, session, now, typeLabel, onDone, onRefused }: Props) {
  const t = useT()
  const newerId = item.proposal?.newerId
  return (
    <div className="pm-pending-item">
      <ConflictRuling
        layout="wide"
        left={item.left}
        right={item.right}
        now={now}
        title={titleOf(item, t, session)}
        note={t(CAUSE_NOTE[item.cause])}
        detail={item.summary}
        typeLabel={typeLabel}
        projectName={projectNameOf(session)}
        headExtra={<ScopeChips />}
        badgeOf={m => (m.id === newerId ? <Chip variant="neutral">{t('pending.held.newer')}</Chip> : undefined)}
        // 同一条目换了一份方案或能用的裁决变了：展开的面板、确认都收起，从默认样子开始
        footer={<HeldActions key={JSON.stringify([item.proposal ?? null, item.verdicts])} item={item} session={session} onDone={onDone} onRefused={onRefused} />}
      />
    </div>
  )
}

/** 方案块：理由、后果（并成版本）或改动（纠错）、原话摘录、旧版说明；方案不是标准形状时只写一句展示不了。 */
function ProposalBlock({ proposal, left, right, isUnshown }: {
  proposal: Proposal | undefined
  left: MemoryCardData | null
  right: MemoryCardData | null
  isUnshown: boolean
}) {
  const t = useT()
  if (proposal === undefined) {
    return isUnshown ? <div className="pm-suggestion"><p className="pm-suggestion-line">{t('pending.held.unshown')}</p></div> : null
  }
  // 读不到的一方没有名称，写「读不到的那条」；两方都读不到时不展示会怎么改，只说读不到
  const missingName = t('pending.held.missingName')
  const nameOf = (id: string) => [left, right].find(m => m?.id === id)?.name ?? missingName
  const olderName = [left, right].find(m => m !== null && m.id !== proposal.newerId)?.name ?? missingName
  const isAllUnreadable = left === null && right === null
  const { draft } = proposal
  return (
    <div className="pm-suggestion">
      <p className="pm-suggestion-line"><strong className="pm-suggestion-title">{proposal.reason}</strong></p>
      {isAllUnreadable ? <p className="pm-suggestion-line">{t('pending.held.membersUnreadable')}</p> : null}
      {proposal.change === 'state-change' && !isAllUnreadable
        ? <p className="pm-suggestion-line">{t('pending.held.versionBody', { old: olderName, current: nameOf(proposal.newerId) })}</p>
        : null}
      {draft !== undefined && !isAllUnreadable
        ? (
          <div className="pm-suggestion-draft">
            <p className="pm-suggestion-into">{t('pending.held.correctLead', { name: nameOf(draft.targetId) })}</p>
            <ul className="pm-held-list" aria-label={t('pending.held.changes')}>
              {draft.name !== undefined ? <li>{t('pending.held.change.name', { value: draft.name })}</li> : null}
              {draft.summary !== undefined ? <li>{t('pending.held.change.summary', { value: draft.summary })}</li> : null}
              <li>{t('pending.held.change.content', { value: draft.content })}</li>
            </ul>
          </div>
        )
        : null}
      {proposal.excerpts.length > 0
        ? (
          <ul className="pm-held-list" aria-label={t('pending.held.excerpts')}>
            {proposal.excerpts.map((x, i) => <li key={i}>{t(x.speaker === 'user' ? 'pending.held.said' : 'pending.held.toolSaid', { text: x.text })}</li>)}
          </ul>
        )
        : null}
      {proposal.olderBoundNote !== undefined ? <p className="pm-suggestion-into">{proposal.olderBoundNote}</p> : null}
    </div>
  )
}

/** 原位确认在问哪一个裁决。 */
type Asking = { verdict: Exclude<ResolveVerdict, 'adopt' | 'as-versions' | 'keep-both'> }

function HeldActions({ item, session, onDone, onRefused }: Pick<Props, 'item' | 'session' | 'onDone' | 'onRefused'>) {
  const t = useT()
  const [isOther, setOther] = useState(false)
  const [asking, setAsking] = useState<Asking | undefined>(undefined)
  const [isPicking, setPicking] = useState(false)
  const action = useCardAction(session, { onOk: resolvedTo(onDone), onHandledElsewhere: onRefused })
  const { left, right, decisionId, proposal, fromKind } = item
  const allowed = new Set(item.verdicts)
  const resolve = (verdict: ResolveVerdict, current?: string) => {
    action.run({ cmd: 'resolve', decisionId, verdict, ...(current !== undefined ? { current } : {}) })
  }
  const hasAdopt = allowed.has('adopt')
  const isConflict = fromKind === 'conflict'
  /** 保留一方时被删的那条和它的字母；两边都留的裁决为 undefined。 */
  const loserOf = (verdict: ResolveVerdict) => (verdict === 'keep-left' ? { keep: 'A', drop: 'B', loser: right } as const
    : verdict === 'keep-right' ? { keep: 'B', drop: 'A', loser: left } as const : undefined)
  // 直接裁决按原来那种发现的卡排：冲突是保留 A、保留 B、并成版本、确实不冲突、记成例外；漏记的变化是确实不冲突、并成版本
  const order: ReadonlyArray<[ResolveVerdict, string]> = isConflict
    ? [['keep-left', t('pending.conflict.keepA')], ['keep-right', t('pending.conflict.keepB')], ['as-versions', t('pending.conflict.asVersions')],
      ['not-conflict', t('pending.conflict.notConflict')], ['exception', t('pending.conflict.exception')]]
    : [['not-conflict', t('pending.conflict.notConflict')], ['as-versions', t('pending.conflict.asVersions')]]
  const pick = (verdict: ResolveVerdict) => {
    if (verdict === 'as-versions') setPicking(true)
    else if (verdict === 'not-conflict' && !isConflict) resolve(verdict)
    else setAsking({ verdict: verdict as Asking['verdict'] })
  }
  const send = (verdict: ResolveVerdict) => { setAsking(undefined); resolve(verdict) }
  const confirmCopy: Partial<Record<ResolveVerdict, { question: string; label: string }>> = {
    'not-conflict': { question: t('pending.conflict.confirmNotConflict'), label: t('pending.conflict.notConflict') },
    'exception': { question: t('pending.conflict.confirmException'), label: t('pending.conflict.exception') },
    'dismiss': { question: t('pending.held.confirmDismiss'), label: t('pending.held.dismissConfirm') },
  }

  let row: ReactNode
  const side = asking === undefined ? undefined : loserOf(asking.verdict)
  if (asking !== undefined && side?.loser?.hasSecret === true) {
    row = (
      <SecretDeleteConfirm
        showTitle={false}
        body={t('pending.conflict.confirmPurge', { keep: side.keep, drop: side.drop })}
        unavailable={action.unavailable}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking.verdict) }}
      />
    )
  } else if (asking !== undefined) {
    const copy = confirmCopy[asking.verdict]
    row = (
      <div className="pm-conflict-actions">
        <SoftDeleteConfirm
          question={side === undefined ? copy?.question : t('pending.conflict.confirmKeep', { keep: side.keep, drop: side.drop })}
          confirmLabel={side === undefined ? copy?.label : t(side.keep === 'A' ? 'pending.conflict.keepA' : 'pending.conflict.keepB')}
          onCancel={() => { setAsking(undefined) }}
          onConfirm={() => { send(asking.verdict) }}
        />
      </div>
    )
  } else if (isPicking && left !== null && right !== null) {
    const label = (letter: 'A' | 'B', m: MemoryCardData) => (isConflict ? t('pending.versions.side', { side: letter, name: m.name }) : m.name)
    row = (
      <ChoicePanel
        legend={t('pending.versions.pick')}
        options={[{ value: left.id, label: label('A', left) }, { value: right.id, label: label('B', right) }]}
        initial={proposal?.newerId ?? newerOf(left, right)}
        hint={t('pending.versions.hint')}
        confirmLabel={t('pending.conflict.asVersions')}
        unavailable={action.unavailable}
        onCancel={() => { setPicking(false) }}
        onConfirm={(current) => { setPicking(false); resolve('as-versions', current) }}
      />
    )
  } else {
    const showDirect = !hasAdopt || isOther
    row = (
      <div className="pm-conflict-actions">
        {hasAdopt ? <Button variant="primary" unavailable={action.unavailable} onClick={() => { resolve('adopt') }}>{t('pending.held.adopt')}</Button> : null}
        {showDirect
          ? order.filter(([verdict]) => allowed.has(verdict)).map(([verdict, label]) => (
            <Button key={verdict} unavailable={action.unavailable} onClick={() => { pick(verdict) }}>{label}</Button>
          ))
          : <Button unavailable={action.unavailable} onClick={() => { setOther(true) }}>{t('pending.held.other')}</Button>}
        {showDirect && allowed.has('dismiss')
          ? <Button variant="ghost" unavailable={action.unavailable} onClick={() => { setAsking({ verdict: 'dismiss' }) }}>{t('pending.held.dismiss')}</Button>
          : null}
      </div>
    )
  }
  return (
    <>
      <ProposalBlock proposal={proposal} left={left} right={right} isUnshown={item.hasUnshownProposal === true} />
      {row}
      {action.feedback}
    </>
  )
}

