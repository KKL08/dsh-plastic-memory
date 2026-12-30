/**
 * 体检的四种新发现：漏记的变化、例外提示、依据已变、跨项目重复。每种只给自己能用的裁决（同服务端 VERDICTS_BY_KIND），
 * 其余组合不出按钮。卡片的样子沿用待处理的既有做法：建议关注的两种同建议整理卡（不带标记，右上角叉是「不再提醒」），
 * 需处理的两种带琥珀圆点、动作在动作行；先选一条再动手的（「新的替换旧的」、提升为全局）在卡里展开单选，同「移到项目…」。
 */
import { useId, useRef, useState, type ReactNode } from 'react'
import { scopeOfMemory, type MemoryCard as MemoryCardData, type PendingItem } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT, type Translate } from '../i18n.tsx'
import { projectLabel } from '../project-name.tsx'
import { AdviceNote } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { blockedReasonOf, Card, dreamsReviewNote, MemoryOf, missingHintOf, newerOf, projectNameOf, resolvedTo, TierDismiss, tidiedOf, titleOf, useCardAction, type CardAction, type CardProps } from './cards.tsx'
import { canHandToModel } from './card-edit.ts'
import { ChoicePanel } from './choice.tsx'
import { BatchEdit, toBatchItems } from '../library/batch-edit.tsx'
import { ActionRow, askOf, BatchRequestPanel, COMMON_REQUESTS, OptionsPanel, PairBox, PlanBlock, SingleBox, type Option } from './unified.tsx'

/**
 * 处理这四种的动作：resolve 结清（带裁决和留作当前的那条），跨项目重复的提升走按记忆提升，撤销按它带回的账本条目。
 * 漏记的变化写了要求走整理所选：应用发 apply-edits，结果同整理所选（撤销全部）；回 stale、not-found 时把对不上的几条交回整理所选（onBehind）。
 */
function useFindingAction({ session, onDone, onRefused }: Pick<CardProps<PendingItem['kind']>, 'session' | 'onDone' | 'onRefused'>, onBehind?: { current: ((memoryIds: readonly string[]) => void) | undefined }, nameOf?: (memoryId: string) => string | undefined): CardAction {
  const resolved = resolvedTo(onDone)
  return useCardAction(session, {
    onOk: (result, command) => {
      if (command.cmd === 'promote-memory') onDone({ kind: 'promoted', target: 'global', decisionId: result.decisionId, memoryId: command.memoryId })
      else if (command.cmd === 'apply-edits') onDone(tidiedOf(result, command.ops, id => nameOf?.(id) ?? id))
      else resolved(result, command)
    },
    onHandledElsewhere: onRefused,
    onFailed: (failure) => {
      const ids = failure.memoryIds
      if (onBehind?.current === undefined || (failure.code !== 'stale' && failure.code !== 'not-found') || ids === undefined || ids.length === 0) return false
      onBehind.current(ids)
      return true
    },
  })
}

/** 说明句开头的摘要：自带句末标点就照用，否则补上当前语言的句号，免得拼出「。。」。 */
function leadOf(summary: string, t: Translate): string {
  const trimmed = summary.trimEnd()
  return /[。！？.!?]$/u.test(trimmed) ? trimmed : t('pending.finding.lead', { summary: trimmed })
}

/** 成员为空时的一句：视图标出这次没读到的（isUnread），说重新体检后再处理；其余是找不到了。 */
function Missing({ isUnread }: { isUnread: boolean }) {
  const t = useT()
  return <p className="pm-pending-text">{t(isUnread ? 'conflict.unread' : 'conflict.missing')}</p>
}

/** 并排的几条记忆，每条一个以名称（或给定的标签）命名的区块，标注跟在原文末尾。 */
function Members({ memories, isUnread = false, session, now, typeLabel, labelOf = m => m.name, projectOf, badgeOf }: {
  memories: ReadonlyArray<MemoryCardData | null>
  /** 视图标出有成员这次没读到。 */
  isUnread?: boolean
  session: BorrowedSession
  now: number
  typeLabel: (type: string) => string
  labelOf?: (memory: MemoryCardData) => string
  projectOf?: (memory: MemoryCardData) => string | undefined
  badgeOf?: (memory: MemoryCardData) => string | undefined
}) {
  const present = memories.filter((m): m is MemoryCardData => m !== null)
  return (
    <>
      <div className={present.length > 1 ? 'pm-pending-advice-group' : undefined}>
        {present.map((m) => {
          const badge = badgeOf?.(m)
          return (
            <section key={m.id} className="pm-pending-advice-side" aria-label={labelOf(m)}>
              <MemoryOf
                session={session} memory={m} now={now} typeLabel={typeLabel} collapsible
                projectName={projectOf?.(m)}
                badge={badge === undefined ? undefined : <Chip variant="neutral">{badge}</Chip>}
              />
            </section>
          )
        })}
      </div>
      {present.length < memories.length ? <Missing isUnread={isUnread} /> : null}
    </>
  )
}

// —— 漏记的变化 ——

export function MissedChangeCard({ item, session, now, typeLabel, onDone, onRefused, onOpenRun }: CardProps<'missed-change'> & { onOpenRun: (runId: string) => void }) {
  const t = useT()
  const gateway = useGateway()
  // 只读这个会话已知的模型状态：页面加载时不问
  const model = gateway.useModel(session, { shouldAsk: false })
  const onBehind = useRef<((memoryIds: readonly string[]) => void) | undefined>(undefined)
  const action = useFindingAction({ session, onDone, onRefused }, onBehind, id => [item.left, item.right].find(m => m?.id === id)?.name)
  const [isPicking, setPicking] = useState(false)
  const [isOther, setOther] = useState(false)
  /** 「其他处理」写了要求后：两条换成整理所选的三步，要求带过去、直接开始出计划。 */
  const [batch, setBatch] = useState<{ request: string; memories: readonly MemoryCardData[] }>()
  const { left, right } = item
  const isUnread = left === null || right === null
  // 面板、输入区开着时有一条变成读不到：都收起，右上角「不再提醒」回来
  const isChoosing = isPicking && !isUnread
  const isAsking = isOther && !isUnread
  const current = item.current === undefined ? undefined : [left, right].find(m => m?.id === item.current) ?? undefined
  const old = current === undefined ? undefined : (current === left ? right : left)
  const resolve = (verdict: 'not-conflict' | 'dismiss') => { action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict }) }
  const asVersions = (id: string) => { action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict: 'as-versions', current: id }) }
  const hasPlan = current !== undefined && old !== null && old !== undefined
  const plan = hasPlan ? t('pending.unified.missed.plan', { current: current.name, old: old.name }) : t('pending.unified.missed.noPlan')
  const after = hasPlan ? t('pending.unified.missed.planAfter', { current: current.name, old: old.name }) : t('pending.unified.missed.noPlanAfter')
  const dreamsNote = dreamsReviewNote(item, onOpenRun, t)
  const isModelUnavailable = model.status === 'unavailable'
  const options: Option[] = [
    { id: 'not-conflict', text: t('pending.conflict.notConflict'), onPick: () => { setOther(false); resolve('not-conflict') } },
    ...(old !== null && old !== undefined ? [{ id: 'keep-other', text: t('pending.unified.keepAsCurrent', { name: old.name }), onPick: () => { setOther(false); asVersions(old.id) } }] : []),
  ]
  if (batch !== undefined) {
    return (
      <Card title={titleOf(item, t, session)}>
        <MissedBatch>
          <BatchEdit
            items={toBatchItems(batch.memories)}
            latest={[left, right].filter((m): m is MemoryCardData => m !== null)}
            session={session}
            initialRequest={batch.request}
            isAutoPlan
            backLabel={t('pending.mergeMany.back')}
            onBack={() => { setBatch(undefined) }}
            onApply={(application, _picked, behind) => {
              onBehind.current = behind
              const { ops, keep } = application
              action.run({ cmd: 'apply-edits', ops, ...(keep.length > 0 ? { keep } : {}) })
            }}
            applyUnavailable={action.unavailable}
            applyFeedback={action.feedback}
          />
        </MissedBatch>
      </Card>
    )
  }
  let row: ReactNode = null
  if (isChoosing) {
    row = (
      <ChoicePanel
        legend={t('pending.versions.pick')}
        options={[{ value: left.id, label: left.name }, { value: right.id, label: right.name }]}
        initial={current?.id ?? newerOf(left, right)}
        hint={t('pending.versions.hint')}
        confirmLabel={t('pending.conflict.asVersions')}
        unavailable={action.unavailable}
        onCancel={() => { setPicking(false) }}
        onConfirm={(id) => { setPicking(false); asVersions(id) }}
      />
    )
  } else if (isAsking && left !== null && right !== null) {
    row = canHandToModel([left, right], isModelUnavailable, true)
      ? (
        <BatchRequestPanel
          session={session}
          count={2}
          label={askOf(2, t)}
          options={options}
          requests={COMMON_REQUESTS.missed}
          unavailable={action.unavailable}
          onClose={() => { setOther(false) }}
          onSubmit={(request) => { setOther(false); setBatch({ request, memories: [left, right] }) }}
        />
      )
      : <OptionsPanel label={askOf(2, t)} options={options} note={blockedReasonOf([left, right], isModelUnavailable, t, undefined, true) ?? t('pending.unified.batchBlocked')} unavailable={action.unavailable} onClose={() => { setOther(false) }} />
  } else if (!isUnread) {
    // 成员读不到时只留右上角的「不再提醒」
    row = (
      <ActionRow
        primary={current !== undefined ? { onClick: () => { asVersions(current.id) } } : { label: t('pending.unified.missed.pick'), onClick: () => { setPicking(true) } }}
        onOther={() => { setOther(true) }}
        unavailable={action.unavailable}
        note={after}
      />
    )
  }
  return (
    <Card
      title={titleOf(item, t, session)}
      aside={isChoosing || isAsking ? undefined : <TierDismiss unavailable={action.unavailable} onClick={() => { resolve('dismiss') }} />}
    >
      {dreamsNote !== undefined ? <p className="pm-pending-hint">{dreamsNote}</p> : null}
      <PairBox
        left={left} right={right} missing={t(item.isMemberUnlocated === true ? 'conflict.unread' : 'conflict.missing')} now={now} typeLabel={typeLabel}
        projectName={projectNameOf(session, t)} onOpenFail={() => { action.fail(t('pending.openFailed')) }}
        badgeOf={m => (m.id === current?.id ? <Chip variant="neutral">{t('pending.missed.current')}</Chip> : undefined)}
      />
      {isUnread ? <AdviceNote label="note">{missingHintOf(item, t)}</AdviceNote> : <PlanBlock suggestion={plan} reason={item.dreamsNote === 'unchanged' ? undefined : leadOf(item.summary, t)} />}
      {row}
      {action.feedback}
    </Card>
  )
}

// —— 例外提示 ——

export function ExceptionCard({ item, session, now, typeLabel, onDone, onRefused }: CardProps<'exception'>) {
  const t = useT()
  const action = useFindingAction({ session, onDone, onRefused })
  return (
    <Card
      title={titleOf(item, t, session)}
      aside={<TierDismiss unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict: 'dismiss' }) }} />}
    >
      <Members memories={item.memories} isUnread={item.isMemberUnlocated === true} session={session} now={now} typeLabel={typeLabel} />
      {item.baselineRef !== undefined ? <p className="pm-pending-hint">{t('pending.exception.baseline', { ref: item.baselineRef })}</p> : null}
      <PlanBlock suggestion={t(item.baselineRef !== undefined ? 'pending.exception.bodyBaseline' : 'pending.exception.body')} reason={leadOf(item.summary, t)} />
      {action.feedback}
    </Card>
  )
}

// —— 依据已变 ——

/** 带小标题的一块（决定、依据）：区块以小标题命名。 */
function Labelled({ label, memory, isUnread, session, now, typeLabel }: {
  label: string
  memory: MemoryCardData | null
  /** 视图标出有成员这次没读到。 */
  isUnread: boolean
  session: BorrowedSession
  now: number
  typeLabel: (type: string) => string
}) {
  const id = useId()
  return (
    <section className="pm-pending-advice-side" aria-labelledby={id}>
      <p id={id} className="pm-finding-label">{label}</p>
      {memory === null ? <Missing isUnread={isUnread} /> : <MemoryOf session={session} memory={memory} now={now} typeLabel={typeLabel} collapsible />}
    </section>
  )
}

export function PremiseCard({ item, session, now, typeLabel, onDone, onRefused, onEditDecision }: CardProps<'premise-changed'> & {
  /** 「去改这条决定 ›」：去记忆查看、定位到这条决定。 */
  onEditDecision: (decision: MemoryCardData) => void
}) {
  const t = useT()
  const action = useFindingAction({ session, onDone, onRefused })
  const { decision, premise } = item
  return (
    <Card title={titleOf(item, t, session)}>
      <div className="pm-pending-advice-group">
        <Labelled label={t('pending.premise.decision')} memory={decision} isUnread={item.isMemberUnlocated === true} session={session} now={now} typeLabel={typeLabel} />
        <Labelled label={t('pending.premise.premise')} memory={premise} isUnread={item.isMemberUnlocated === true} session={session} now={now} typeLabel={typeLabel} />
      </div>
      <AdviceNote>
        {decision !== null && premise !== null ? t('pending.premise.body', { premise: premise.name, decision: decision.name }) : leadOf(item.summary, t)}
        {decision !== null
          ? <button type="button" className="pm-link" onClick={() => { onEditDecision(decision) }}>{t('pending.premise.edit')}</button>
          : null}
      </AdviceNote>
      <div className="pm-pending-actions">
        <Button unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict: 'dismiss' }) }}>
          {t('pending.premise.stillHolds')}
        </Button>
      </div>
      {action.feedback}
    </Card>
  )
}

// —— 跨项目重复 ——

export function CrossDuplicateCard({ item, session, now, typeLabel, onDone, onRefused }: CardProps<'cross-duplicate'>) {
  const t = useT()
  const action = useFindingAction({ session, onDone, onRefused })
  const [isOther, setOther] = useState(false)
  // 所在项目这次没读全、没读到的那条（null）写没读到，不能选来提升；全都没读到时只写原因，不给建议和按钮
  const present = item.memories.filter((m): m is MemoryCardData => m !== null)
  const isAllUnread = present.length === 0
  const projectOf = (m: MemoryCardData) => (m.workspacePath === undefined ? undefined : projectLabel(m.workspacePath, t))
  const promoted = present.find(m => m.id === item.promoteId)
  const promote = (memory: MemoryCardData) => { action.run({ cmd: 'promote-memory', memoryId: memory.id, layer: scopeOfMemory(memory) }) }
  const onOpenFail = () => { action.fail(t('pending.openFailed')) }
  const badgeOf = (m: MemoryCardData) => (m.id === item.promoteId ? <Chip variant="neutral">{t('pending.crossDup.suggested')}</Chip> : undefined)
  // 留在各自项目由右上角的「暂不处理」承担，「直接处理」里只有提升另一条；一条也没有时不给「其他处理」
  const options: Option[] = present.filter(m => m.id !== item.promoteId).map(m => ({
    id: m.id, text: t('pending.unified.crossDup.promoteIn', { project: projectOf(m) ?? m.name }), onPick: () => { setOther(false); promote(m) },
  }))
  return (
    <Card title={titleOf(item, t, session)} aside={<TierDismiss unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'resolve', decisionId: item.decisionId, verdict: 'dismiss' }) }} />}>
      {item.memories.length === 2
        ? (
          <PairBox
            left={item.memories[0]!} right={item.memories[1]!} missing={t('conflict.unread')} now={now} typeLabel={typeLabel}
            projectName={projectOf} badgeOf={badgeOf} onOpenFail={onOpenFail}
          />
        )
        : (
          <>
            <div className="pm-unified-pair">
              {present.map(m => <SingleBox key={m.id} memory={m} now={now} typeLabel={typeLabel} projectName={projectOf} badgeOf={badgeOf} onOpenFail={onOpenFail} />)}
            </div>
            {!isAllUnread && present.length < item.memories.length ? <Missing isUnread /> : null}
          </>
        )}
      {isAllUnread
        ? <AdviceNote label="note">{t('pending.unified.crossDup.allUnread')}</AdviceNote>
        : (
          <>
            <PlanBlock
              suggestion={promoted === undefined ? t('pending.unified.crossDup.noPlan') : t('pending.unified.crossDup.plan', { name: promoted.name, project: projectOf(promoted) ?? '' })}
            />
            {isOther
              ? <OptionsPanel label={askOf(item.memories.length, t)} options={options} note={t('pending.unified.optionsNote')} unavailable={action.unavailable} onClose={() => { setOther(false) }} />
              : (
                <ActionRow
                  primary={promoted === undefined ? undefined : { onClick: () => { promote(promoted) } }}
                  onOther={options.length === 0 ? undefined : () => { setOther(true) }}
                  unavailable={action.unavailable}
                  note={t(promoted === undefined ? 'pending.unified.globalAfter' : 'pending.unified.crossDup.planAfter')}
                />
              )}
          </>
        )}
      {action.feedback}
    </Card>
  )
}

/** 整理所选收起时焦点回到卡上。 */
function MissedBatch({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  return <div ref={root}>{children}</div>
}
