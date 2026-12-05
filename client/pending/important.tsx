/**
 * 「重要、等你定」：记忆梦境核实过、但因为改的是重要记忆或有一条锁定而没有直接处理的一对，交给用户定。
 * 外壳同横向冲突（琥珀圆点、A / B 两张记忆卡），标题下写没有直接处理的原因和条目摘要。
 * 有方案时记忆下面是方案块：「建议：」会怎么改、「理由：」、「依据：」引用的对话（默认收起）。
 * 卡面按状态排，同横向冲突卡：
 * - 成员读不到：只有文字次操作「忽略这条发现」（服务端给 dismiss 时），先原位确认。
 * - 能交给模型（card-edit.ts canHandToModel）：有方案是「按建议处理」「其他处理」，没有方案只有「其他处理」；直接裁决收进输入区的「直接处理」。
 * - 不能交给模型：写原因；「其他处理」展开只有「直接处理」一排和原因，有方案时「按建议处理」照常。
 * 直接裁决按原来那种发现（conflictDirectVerdicts）和服务端给的 verdicts 取交集；按钮的确认沿用原来那种发现的卡：
 * 原是冲突的，保留一方、都保留不算冲突、记成例外先原位确认；原是漏记的变化的，都保留不算冲突直接发；新的替换旧的走选择面板。
 * 「其他处理」里按要求生成的方案由卡片发 apply-proposal（带方案）；融合的结果卡同横向冲突，保留一方、都保留按现有裁决的结果卡。方案和摘录的文字都按纯文本显示。
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  conflictDirectVerdicts, conflictModelActions, isGlobalProjectPair,
  type DreamsProposalView, type MemoryCard as MemoryCardData, type MemoryCommand, type ResolveVerdict,
} from '../../src/gui/contract.ts'
import { useGateway } from '../gateway.ts'
import { formatCalendarDay, useT } from '../i18n.tsx'
import { AdviceNote } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { Icon } from '../ui/Icon.tsx'
import { ConflictRuling } from '../ui/ConflictRuling.tsx'
import { SecretDeleteConfirm, SoftDeleteConfirm } from '../command/confirm.tsx'
import {
  blockedReasonOf, mergeSidesOf, newerOf, planMergedOf, projectNameOf, resolvedTo, ScopeChips, sentKindOf, titleOf, useCardAction, useFailOnOpen, useOpenFailures,
  type CardProps, type SentKind,
} from './cards.tsx'
import { ChoicePanel } from './choice.tsx'
import { conflictRequestsOf, DIRECT_LABEL, ProposalRequest, useRequestSlot, verdictOption, type DirectVerdict } from './proposal.tsx'
import { PlanSection } from './suggestion.tsx'
import { canHandToModel } from './card-edit.ts'
import { ActionRow, askOf, COMMON_REQUESTS, openMemory, OptionsPanel } from './unified.tsx'

type Props = CardProps<'important-pending'>
type Proposal = NonNullable<Props['item']['proposal']>

/** 来由句：按没有直接处理的原因。 */
const CAUSE_NOTE = { important: 'pending.held.cause.important', locked: 'pending.held.cause.locked' } as const

export function ImportantPendingCard({ item, session, now, typeLabel, onDone, onRefused }: Props) {
  const t = useT()
  const newerId = item.proposal?.newerId
  const [openFailures, bump] = useOpenFailures()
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
        isMemberUnlocated={item.isMemberUnlocated === true}
        typeLabel={typeLabel}
        projectName={projectNameOf(session)}
        headExtra={<ScopeChips />}
        badgeOf={m => (m.id === newerId ? <Chip variant="neutral">{t('pending.held.newer')}</Chip> : undefined)}
        metaEndOf={m => openMemory(m, bump)}
        footer={<HeldActions item={item} session={session} now={now} onDone={onDone} onRefused={onRefused} openFailures={openFailures} />}
      />
    </div>
  )
}

/**
 * 方案块：「建议：」会怎么改（「新的替换旧的」写哪条并为哪条的历史版本和后果；纠错写改写哪条和改动），旧版说明在它下面；
 * 「理由：」；有摘录时「依据：」。方案不是标准形状时只写一句展示不了。
 */
function ProposalBlock({ proposal, left, right, isUnshown, now }: {
  proposal: Proposal | undefined
  left: MemoryCardData | null
  right: MemoryCardData | null
  isUnshown: boolean
  now: number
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
  const lead = isAllUnreadable ? t('pending.held.membersUnreadable')
    : proposal.change === 'state-change' ? t('pending.held.versionLead', { old: olderName, current: nameOf(proposal.newerId) })
      : draft !== undefined ? t('pending.held.correctLead', { name: nameOf(draft.targetId) }) : undefined
  const versionNote = proposal.change === 'state-change' && !isAllUnreadable ? <p className="pm-suggestion-into">{t('pending.held.versionAfter', { old: olderName })}</p> : null
  const changes = draft !== undefined && !isAllUnreadable
    ? (
      <ul className="pm-held-list" aria-label={t('pending.held.changes')}>
        {draft.name !== undefined ? <li>{t('pending.held.change.name', { value: draft.name })}</li> : null}
        {draft.summary !== undefined ? <li>{t('pending.held.change.summary', { value: draft.summary })}</li> : null}
        <li>{t('pending.held.change.content', { value: draft.content })}</li>
      </ul>
    )
    : null
  // 旧的一方用出处时间当上限：视图给时刻，按语言写成一句；上一版账本存的整句照原样
  const boundNote = proposal.olderBoundAt !== undefined
    ? <p className="pm-suggestion-into">{t('pending.held.olderBound', { date: formatCalendarDay(proposal.olderBoundAt, now, t) })}</p>
    : proposal.olderBoundNote !== undefined ? <p className="pm-suggestion-into">{proposal.olderBoundNote}</p> : null
  // 三样都没有时不给建议下面那一行
  const after = versionNote === null && changes === null && boundNote === null ? undefined : <>{versionNote}{changes}{boundNote}</>
  return (
    <div className="pm-suggestion pm-plan">
      <PlanSection label="pending.plan.suggestion" after={after}>{lead !== undefined ? <strong className="pm-plan-lead">{lead}</strong> : null}</PlanSection>
      <PlanSection label="pending.plan.why">{proposal.reason}</PlanSection>
      {proposal.excerpts.length > 0 ? <Evidence excerpts={proposal.excerpts} now={now} /> : null}
    </div>
  )
}

type Excerpt = DreamsProposalView['excerpts'][number]

/**
 * 「依据：」默认收起，只写「引用了 N 句对话」；展开先一句说明，再逐句：上一小行出处，下一行原话（工具输出等宽）。
 * 出处：这一句和上一句都有会话编号且相同写「同一次对话」；否则有时刻写「{日期}的对话」，没有写「对话里」。日期是本机时区的日历日期。
 */
function Evidence({ excerpts, now }: { excerpts: readonly Excerpt[]; now: number }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const listId = useId()
  const n = excerpts.length
  const one = n === 1
  const sourceOf = (x: Excerpt, i: number) => {
    const prev = i > 0 ? excerpts[i - 1] : undefined
    const speaker = t(x.speaker === 'user' ? 'pending.plan.you' : 'pending.plan.tool')
    if (prev?.sessionIndex !== undefined && prev.sessionIndex === x.sessionIndex) return t('pending.plan.sameSession', { speaker })
    if (x.at !== undefined) return t('pending.plan.datedSession', { date: formatCalendarDay(x.at, now, t), speaker })
    return t('pending.plan.someSession', { speaker })
  }
  return (
    <PlanSection
      label="pending.plan.evidence"
      after={isOpen
        ? (
          <div id={listId} className="pm-plan-evidence">
            <p className="pm-suggestion-into">{t(one ? 'pending.plan.evidenceIntro.one' : 'pending.plan.evidenceIntro', { n })}</p>
            <ul className="pm-held-list" aria-label={t('pending.plan.quotes')}>
              {excerpts.map((x, i) => (
                <li key={i}>
                  <span className="pm-plan-source">{sourceOf(x, i)}</span>
                  {x.speaker === 'tool' ? <code className="pm-plan-quote pm-plan-quote--tool">{x.text}</code> : <span className="pm-plan-quote">{x.text}</span>}
                </li>
              ))}
            </ul>
          </div>
        )
        : undefined}
    >
      <button type="button" className="pm-plan-toggle" aria-expanded={isOpen} aria-controls={listId} onClick={() => { setOpen(v => !v) }}>
        {t(one ? 'pending.plan.evidenceCount.one' : 'pending.plan.evidenceCount', { n })}<Icon name="chevronRight" size={12} className="pm-plan-caret" />
      </button>
    </PlanSection>
  )
}

/** 原位确认在问哪一个裁决。 */
type Asking = { verdict: Exclude<ResolveVerdict, 'adopt' | 'as-versions' | 'keep-both'> }

function HeldActions({ item, session, now, onDone, onRefused, openFailures }: Pick<Props, 'item' | 'session' | 'now' | 'onDone' | 'onRefused'> & { openFailures: number }) {
  const t = useT()
  const gateway = useGateway()
  // 只读这个会话已知的模型状态：页面加载时不问（问一次会在借来的会话日志里留一条记录）
  const model = gateway.useModel(session, { shouldAsk: false })
  const [asking, setAsking] = useState<Asking | undefined>(undefined)
  const [isPicking, setPicking] = useState(false)
  /** 按要求应用回 stale 的次数：交给输入区作废手上的方案。 */
  const [voided, setVoided] = useState(0)
  /** 卡上的请求回过拿不到模型的那个会话：换了会话不再算。 */
  const [modelGoneIn, setModelGoneIn] = useState<string | undefined>(undefined)
  const isModelGone = session.kind === 'ready' && modelGoneIn === session.sessionId
  /** 最近发出的是哪种命令：失败处理器拿不到命令，靠它分清 stale 是按要求应用的还是直接裁决的。 */
  const sent = useRef<SentKind>('other')
  const { left, right, decisionId, proposal, fromKind } = item
  const isModelUnavailable = model.status === 'unavailable' || isModelGone
  const canRequest = canHandToModel([left, right], isModelUnavailable)
  /** 不能交给模型时「其他处理」展开的直接处理（不过模型）。 */
  const [isOptionsOpen, setOptionsOpen] = useState(false)
  // 展开时才问到拿不到模型：换成直接处理那一排；成员变了（含密钥等）照旧收起
  const slot = useRequestSlot(decisionId, canRequest, () => { if (isModelUnavailable) setOptionsOpen(true) })
  // 同一条目换了一份方案或能用的裁决变了：开着的原位确认、选版本收起；拿不到模型的记忆、输入区和手上的方案照旧
  const shape = JSON.stringify([proposal ?? null, item.verdicts])
  useEffect(() => {
    setAsking(undefined)
    setPicking(false)
  }, [shape])
  const action = useCardAction(session, {
    onOk: (result, command) => {
      const requested = command.cmd === 'apply-proposal' ? command.proposal : undefined
      const sides = requested?.action === 'merge' ? mergeSidesOf(requested.ops, left, right) : undefined
      if (sides === undefined) { resolvedTo(onDone)(result, command); return }
      onDone(planMergedOf(result, sides, 'request'))
    },
    // 条目已在别处处理（梦境处理掉、已结清）：手上的方案一并丢掉
    onHandledElsewhere: () => { slot.close(); onRefused() },
    // 按要求应用回 stale 是方案作废，交给输入区写明原因；其余照常在卡上写
    onFailed: (failure) => {
      if (failure.code !== 'stale' || sent.current !== 'request') return false
      setVoided(n => n + 1)
      return true
    },
  })
  useFailOnOpen(openFailures, action)
  const run = (command: MemoryCommand) => {
    sent.current = sentKindOf(command)
    action.run(command)
  }
  const allowed = new Set(item.verdicts)
  const resolve = (verdict: ResolveVerdict, current?: string) => {
    run({ cmd: 'resolve', decisionId, verdict, ...(current !== undefined ? { current } : {}) })
  }
  const hasAdopt = allowed.has('adopt')
  const isConflict = fromKind === 'conflict'
  const isUnreadable = left === null || right === null
  const isRequesting = canRequest && slot.isOpen
  /** 「其他处理」面板此刻画没画：画面板、原位确认放面板里还是卡底，都按它。成员读不到时不画，卡底只有「忽略这条发现」。 */
  const isOptionsPanel = isOptionsOpen && !canRequest && !isUnreadable
  const isPanelShown = (isRequesting && !isUnreadable) || isOptionsPanel
  // 同横向：面板不再画时展开记号复位、面板里的原位确认一起清掉；「忽略这条发现」的确认在卡底，不受影响
  useEffect(() => {
    if (isOptionsOpen && (canRequest || isUnreadable)) setOptionsOpen(false)
    if (!isPanelShown) setAsking(ask => (ask !== undefined && ask.verdict !== 'dismiss' ? undefined : ask))
  }, [isOptionsOpen, canRequest, isUnreadable, isPanelShown])
  const direct = left === null || right === null ? []
    : conflictDirectVerdicts(fromKind, isGlobalProjectPair(left.scope, right.scope)).filter(v => allowed.has(v))
  /** 保留一方时被删的那条和它的字母；两边都留的裁决为 undefined。 */
  const loserOf = (verdict: ResolveVerdict) => (verdict === 'keep-left' ? { keep: 'A', drop: 'B', loser: right } as const
    : verdict === 'keep-right' ? { keep: 'B', drop: 'A', loser: left } as const : undefined)
  const pick = (verdict: DirectVerdict) => {
    if (verdict === 'as-versions') setPicking(true)
    else if (verdict === 'not-conflict' && !isConflict) resolve(verdict)
    else setAsking({ verdict })
  }
  /** 直接处理里这一项点下去怎么走（同 pick）：只有原是漏记的变化的「都保留，不算冲突」当场发，其余先选当前或原位确认。 */
  const natureOf = (verdict: DirectVerdict) => (verdict === 'not-conflict' && !isConflict ? undefined : 'confirm' as const)
  const send = (verdict: ResolveVerdict) => { setAsking(undefined); resolve(verdict) }
  const giveUp = () => { setModelGoneIn(session.kind === 'ready' ? session.sessionId : undefined); slot.close() }
  const confirmCopy: Partial<Record<ResolveVerdict, { question: string; label: string }>> = {
    'not-conflict': { question: t('pending.conflict.confirmNotConflict'), label: t('pending.conflict.notConflict') },
    'exception': { question: t('pending.conflict.confirmException'), label: t('pending.conflict.exception') },
    'dismiss': { question: t('pending.held.confirmDismiss'), label: t('pending.held.dismissConfirm') },
  }
  // 不能交给模型时的原因（成员都在时）：含密钥、卡上没有版本、拿不到模型（同横向冲突卡）
  const blocked = isUnreadable || canRequest ? undefined : blockedReasonOf([left, right], isModelUnavailable, t)

  // 原位确认：直接处理里点的换掉面板里那一排，成员读不到时的「忽略这条发现」在卡底。
  let confirm: ReactNode = null
  const side = asking === undefined ? undefined : loserOf(asking.verdict)
  if (asking !== undefined && side?.loser?.hasSecret === true) {
    confirm = (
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
    confirm = (
      <SoftDeleteConfirm
        question={side === undefined ? copy?.question : t('pending.conflict.confirmKeep', { drop: side.drop })}
        confirmLabel={side === undefined ? copy?.label : t(side.keep === 'A' ? 'pending.conflict.keepA' : 'pending.conflict.keepB')}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking.verdict) }}
      />
    )
  }
  // 直接处理里点的只在面板里；卡底只放成员读不到时的「忽略这条发现」
  const isAskInPanel = asking !== undefined && asking.verdict !== 'dismiss' && isPanelShown
  let row: ReactNode = null
  if (asking?.verdict === 'dismiss') {
    row = <div className="pm-unified-actions">{confirm}</div>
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
  } else if (isUnreadable) {
    row = allowed.has('dismiss')
      ? (
        <div className="pm-unified-actions">
          <Button variant="ghost" unavailable={action.unavailable} onClick={() => { setAsking({ verdict: 'dismiss' }) }}>{t('pending.held.dismiss')}</Button>
        </div>
      )
      : null
  } else if (isOptionsPanel) {
    row = (
      <OptionsPanel
        label={askOf(2, t)}
        options={direct.map(verdict => verdictOption(verdict, t(DIRECT_LABEL[verdict]), natureOf(verdict), () => {
          if (verdict === 'as-versions') setOptionsOpen(false)
          pick(verdict)
        }))}
        confirm={isAskInPanel ? confirm : undefined}
        note={blocked}
        unavailable={action.unavailable}
        onClose={() => { setOptionsOpen(false) }}
      />
    )
  } else if (!isRequesting) {
    row = (
      <ActionRow
        primary={hasAdopt ? { onClick: () => { resolve('adopt') } } : undefined}
        onOther={canRequest ? slot.open : direct.length > 0 ? () => { setOptionsOpen(true) } : undefined}
        unavailable={action.unavailable}
      />
    )
  }
  return (
    <>
      <ProposalBlock proposal={proposal} left={left} right={right} isUnshown={item.hasUnshownProposal === true} now={now} />
      {blocked !== undefined && !isOptionsOpen ? <AdviceNote label="note">{blocked}</AdviceNote> : null}
      {isRequesting && left !== null && right !== null
        ? (
          <ProposalRequest
            decisionId={decisionId} left={left} right={right} session={session}
            options={direct.map(verdict => verdictOption(verdict, t(DIRECT_LABEL[verdict]), natureOf(verdict), () => { pick(verdict) }))}
            confirm={isAskInPanel ? confirm : undefined}
            requests={conflictRequestsOf(COMMON_REQUESTS.held, conflictModelActions('horizontal', fromKind))}
            unavailable={action.unavailable} isHidden={isPicking} voided={voided}
            discardAsk={slot.isAskingDiscard
              ? <SoftDeleteConfirm question={t('library.edit.discard')} confirmLabel={t('library.edit.discardConfirm')} onCancel={slot.keep} onConfirm={slot.discard} />
              : undefined}
            onClose={slot.close}
            onApply={(requested) => { run({ cmd: 'apply-proposal', decisionId, proposal: requested }) }}
            onRefused={onRefused}
            onDirtyChange={slot.report}
            onUnavailable={giveUp}
          />
        )
        : null}
      {row}
      {action.feedback}
    </>
  )
}
