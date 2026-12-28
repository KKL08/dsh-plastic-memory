/**
 * 待处理「建议关注」里记忆梦境交给用户的稿，和别的卡同一副骨架：标题（按稿的种类）→ 说明行（只写日期，不写是哪次对话）→
 * 稿画成的记忆卡（补出处的稿画要补出处的那条）→ 建议块（「建议」「理由」）→ 回看补记的稿接依据原话 → 更新、补充、补回的稿接收起的「对照原文」→
 * 底行「其他处理」「按建议处理」，右上角的叉是「忽略」。
 * 「其他处理」只有能改稿的三种（新建、更新、补充）有：交给模型改稿后采纳，或直接忽略。补出处、补回历史版本的稿没有可改的内容，不出。
 * 采纳、忽略发 review-drafts；做成了交给列表收成一行结果（DreamDraftResult）。采纳时稿要作用的那条改过或不在了：卡留着写明原因，
 * 只剩「忽略」；忽略时这份稿刚在别处处理过：交给列表在卡外写一句没有生效。模型写的正文、理由、节选一律按纯文本显示。
 */
import { createContext, useContext, useId, useState } from 'react'
import { dreamDraftKey, type MemoryCard as MemoryCardData, type MemoryCommandResult, type PendingItem, type RevisedDraft, type ReviewDraftOutcome, type Scope } from '../../src/gui/contract.ts'
import { nameIn } from '../dreams/names.ts'
import { formatCalendarDay, useT, type Translate } from '../i18n.tsx'
import type { NavStore } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { Button } from '../ui/Button.tsx'
import { RulingSide } from '../ui/ConflictRuling.tsx'
import { DismissButton } from '../ui/DismissButton.tsx'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { Card, ResultShell, titleOf, useCardAction, type CardProps, type Outcome } from './cards.tsx'
import type { EditDraft } from './edit.tsx'
import { ModelEditPanel } from './model-edit.tsx'
import { ActionRow, COMMON_REQUESTS, PlanBlock, type Option } from './unified.tsx'

type Draft = Extract<PendingItem, { kind: 'dreams-draft' }>
type Adopted = Extract<Outcome, { kind: 'draft-adopted' }>

/** 对着一条已有记忆改的稿内容超过几行收起。 */
const TARGETED_LINES = 4

/**
 * 上一次批量处理里这份稿没做成的原因：忙、失败（采纳、忽略都算），或采纳时它要作用的那条改过、不在了。
 * 卡上照单张处理时一样写出来；由列表按行给出，这张卡自己再发命令时列表收起它。
 */
export const DraftBatchRefusal = createContext<DraftRefusal | undefined>(undefined)
/** 一份稿没做成的结果：review-drafts 逐份结果里采纳、忽略以外的那几种。 */
export type DraftRefusal = Exclude<ReviewDraftOutcome, 'adopted' | 'dismissed'>
/** 一份稿做成了收成的结果行：采纳、忽略。 */
export type DraftDone = Adopted | Extract<Outcome, { kind: 'draft-dismissed' }>
type ReviewDraftRow = NonNullable<Extract<MemoryCommandResult, { ok: true }>['reviewDrafts']>[number]

/**
 * review-drafts 一份的结果 → 卡的结果：采纳、忽略做成了收成结果行（采纳带回执、写下的那条，按要求改过的带改后稿），
 * 其余是没做成的原因；没有这一份按没处理成。单张和批量共用；逐份结果的顺序同命令里的 items（契约），调用方按位置取。
 */
export function draftOutcomeOf(row: ReviewDraftRow | undefined, revised?: RevisedDraft): DraftDone | DraftRefusal {
  const outcome = row?.outcome ?? 'failed'
  if (outcome === 'adopted') {
    return {
      kind: 'draft-adopted', ...(row?.receiptOp !== undefined ? { receiptOp: row.receiptOp } : {}), ...(row?.memoryId !== undefined ? { memoryId: row.memoryId } : {}),
      ...(revised !== undefined ? { revised } : {}),
    }
  }
  return outcome === 'dismissed' ? { kind: 'draft-dismissed' } : outcome
}

/** 一份梦境稿的卡（见文件开头）。 */
export function DreamDraftCard({ item, session, now, onDone, onRefused }: CardProps<'dreams-draft'>) {
  const t = useT()
  const [isOther, setOther] = useState(false)
  /** 采纳时回的、这份稿没有写入的原因（目标改过、不在了）：之后只剩「忽略」。 */
  const [refusedAdopt, setRefusedAdopt] = useState<'stale' | 'gone' | undefined>(undefined)
  /** 没处理成（忙、失败）：写一句，按钮照旧可点。 */
  const [retry, setRetry] = useState<'busy' | 'failed' | undefined>(undefined)
  const batch = useContext(DraftBatchRefusal)
  const shownRetry = retry ?? (batch === 'busy' || batch === 'failed' ? batch : undefined)
  const shownRefused = refusedAdopt ?? (batch === 'stale' || batch === 'gone' ? batch : undefined)
  const action = useCardAction(session, {
    onOk: (result, command) => {
      if (command.cmd !== 'review-drafts') return
      // 单张只发这一份：结果按位置取第一份
      const outcome = draftOutcomeOf(result.reviewDrafts?.[0], command.items[0]?.revised)
      if (typeof outcome !== 'string') { onDone(outcome); return }
      if (outcome === 'busy' || outcome === 'failed') { setRetry(outcome); return }
      if (command.action === 'dismiss') { onRefused(); return }
      setOther(false)
      setRefusedAdopt(outcome)
    },
    onHandledElsewhere: onRefused,
  })
  const send = (kind: 'adopt' | 'dismiss', revised?: RevisedDraft) => {
    setRetry(undefined)
    action.run({ cmd: 'review-drafts', action: kind, items: [revised === undefined ? item.ref : { ...item.ref, revised }] })
  }
  const card = cardOf(item, draftName(t, item))
  const canOther = shownRefused === undefined && canHandOff(item)
  return (
    <Card
      title={titleOf(item, t, session)}
      note={noteOf(t, item, now)}
      aside={isOther ? undefined : <DismissButton label={t('dreams.drafts.dismiss')} unavailable={action.unavailable} onClick={() => { send('dismiss') }} />}
    >
      <DraftMemory item={item} card={card} now={now} />
      <DraftPlan item={item} now={now} />
      {item.ref.source === 'drill' ? null : <Evidence item={item} />}
      {item.target?.original !== undefined && isTargeted(item) ? <OriginalFold text={item.target.original} /> : null}
      {shownRefused !== undefined ? <p className="pm-pending-error" role="status">{refusedText(t, item, shownRefused)}</p> : null}
      {shownRetry !== undefined ? <p className="pm-pending-error" role="status">{t(`dreams.drafts.${shownRetry}`)}</p> : null}
      {shownRefused !== undefined ? null
        : isOther && canOther
          ? (
            <DraftOther
              item={item}
              card={card}
              session={session}
              unavailable={action.unavailable}
              onClose={() => { setOther(false) }}
              onDismiss={() => { setOther(false); send('dismiss') }}
              onApply={(draft) => { send('adopt', revisedFor(item, draft)) }}
            />
          )
          : (
            <ActionRow
              primary={{ onClick: () => { send('adopt') } }}
              onOther={canOther ? () => { setOther(true) } : undefined}
              unavailable={action.unavailable}
              note={afterOf(t, item)}
            />
          )}
      {action.feedback}
    </Card>
  )
}

/** 按要求改过再采纳的那一句：只有能改稿的三种有（canHandOff）。 */
const REVISED_KEYS = {
  create: 'dreams.drafts.adopted.createRevised', update: 'dreams.drafts.adopted.updateRevised', refine: 'dreams.drafts.adopted.refineRevised',
} as const

/**
 * 稿处理后的一行结果。采纳：「已采纳」+ 写下了什么，带「撤销」（按回执撤这一笔）和「去修改 ›」（跳到写下的那条），下面画稿；
 * 撤销做成后原地换成「已撤销」，不再给撤销、去修改（稿不会回到等你定，列表不必等它回来）。忽略：「已忽略」，不带撤销，不画稿。
 */
export function DreamDraftResult({ item, outcome, session, now, nav, onUndone, onRefused }: {
  item: Draft
  outcome: DraftDone
  session: CardProps<'dreams-draft'>['session']
  now: number
  nav: NavStore
  /** 撤销做成了（列表收起上一次批量的汇总）。 */
  onUndone: () => void
  onRefused: () => void
}) {
  const t = useT()
  const [isUndone, setUndone] = useState(false)
  const action = useCardAction(session, { onOk: () => { setUndone(true); onUndone() }, onHandledElsewhere: onRefused })
  const title = titleOf(item, t, session)
  if (outcome.kind === 'draft-dismissed') {
    return <ResultShell title={title} result={t('dreams.drafts.dismissed')} body={t('dreams.drafts.dismissed.text')} actions={null} />
  }
  const name = draftName(t, item)
  const { revised, receiptOp, memoryId } = outcome
  const shown = isUndone || revised === undefined ? item : { ...item, content: revised.content, ...(revised.summary !== undefined ? { summary: revised.summary } : {}) }
  const body = isUndone ? t('dreams.drafts.adopted.undone')
    : revised !== undefined ? t(REVISED_KEYS[item.draftKind as keyof typeof REVISED_KEYS], { name })
      : adoptedText(t, item, name)
  return (
    <ResultShell
      title={title}
      result={t(isUndone ? 'dreams.drafts.undone' : 'dreams.drafts.adopted')}
      body={body}
      actions={isUndone ? null : (
        <>
          {receiptOp === undefined
            ? null
            : <Button variant="ghost" unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'undo', decisionId: item.ref.decisionId, op: receiptOp }) }}>{t('dreams.drafts.undo')}</Button>}
          {memoryId === undefined
            ? null
            : (
              <button type="button" className="pm-link" onClick={() => { nav.navigate({ view: 'library', scope: writtenScope(item), memoryId, detail: true }) }}>
                {t('dreams.drafts.edit')}
              </button>
            )}
        </>
      )}
    >
      <DraftMemory item={shown} card={cardOf(shown, name)} now={now} />
      {action.feedback}
    </ResultShell>
  )
}

/**
 * 稿的正文：不带栏头，只画竖线和正文，不带信息行（稿还不是一条记忆，信息行的时间会和说明行的日期打架）；
 * 更新、补充、补回的稿内容超过 4 行收起，下面写摘要。
 */
function DraftMemory({ item, card, now }: { item: Draft; card: MemoryCardData; now: number }) {
  const hasTarget = isTargeted(item)
  return (
    <RulingSide label={card.name}>
      <MemoryCard memory={card} now={now} hideMeta collapsible {...(hasTarget ? { collapsedLines: TARGETED_LINES } : {})} />
      {hasTarget && item.summary !== undefined
        ? <p className="pm-draft-summary"><DraftSummary item={item} /></p>
        : null}
    </RulingSide>
  )
}

/** 稿带的摘要那一行：更新、补充写「摘要改成」，补回写「那一版的摘要」。 */
function DraftSummary({ item }: { item: Draft }) {
  const t = useT()
  return <>{t(item.draftKind === 'recovered' ? 'dreams.drafts.summary.recovered' : 'dreams.drafts.summary.refine', { summary: item.summary ?? '' })}</>
}

/**
 * 稿在卡上、结果行、勾选框读屏名里的名字：稿写的那条的名字。下钻的稿读不到目标的名字时：目标已不在写「一条已不在的记忆」，
 * 没说不在（所在范围有文件读不出）写名字读不到、在哪。
 */
export function draftName(t: Translate, item: Draft): string {
  return item.name ?? targetName(t, item)
}

/** 稿要改的那条现在的名字（更新稿可能换名字，回看补记的稿总带着稿自己的名字）：读到了用它，读不到时同 draftName。 */
function targetName(t: Translate, { target }: Draft): string {
  if (target?.name !== undefined) return target.name
  if (target === undefined || target.isGone === true) return t('dreams.runs.gone')
  return target.scope.kind === 'global' ? t('dreams.runs.nameUnreadable.global') : t('dreams.runs.nameUnreadable.workspace', { scope: projectLabel(target.scope.workspacePath, t) })
}

/**
 * 卡的正文画成记忆卡。补出处的稿画要补出处的那条（名字、原文、类型、所在范围；读不到原文时画稿）；其余画稿：正文、摘要、
 * 范围（运行所在的范围）。来源按来历（用户说过的算你，其余算 agent），时间是这次运行。
 */
function cardOf(item: Draft, name: string): MemoryCardData {
  const { target } = item
  const isTarget = item.draftKind === 'corroborate' && target?.original !== undefined
  const at = isTarget ? target.scope : runScopeOf(item)
  return {
    id: dreamDraftKey(item.ref), tags: [],
    ...(isTarget
      ? { name: target.name ?? name, type: target.type ?? '', summary: '', content: target.original! }
      : { name, type: item.type ?? '', summary: item.summary ?? '', content: item.content }),
    scope: at.kind, ...(at.kind === 'workspace' ? { workspacePath: at.workspacePath } : {}),
    createdAt: item.runAt, updatedAt: item.runAt, lastConfirmedAt: item.runAt, filePath: '',
    sourceMode: item.provenance === 'stated' ? 'user-explicit' : 'agent-inferred',
  }
}

/** 能交给模型改的稿：新建、更新、补充。补出处只补出处、补回只记进历史，没有可改的稿。 */
const canHandOff = (item: Draft) => item.draftKind in REVISED_KEYS

/** 对着一条已有记忆改的稿：更新、补充、补回（回看补记和下钻都会交来补回的稿）。 */
const isTargeted = (item: Draft) => item.draftKind === 'update' || item.draftKind === 'refine' || item.draftKind === 'recovered'

/** 「应用」时的改后稿：补充的稿不带摘要时也不写摘要。 */
const revisedFor = (item: Draft, draft: EditDraft): RevisedDraft => (item.draftKind === 'refine' && item.summary === undefined
  ? { content: draft.content }
  : { content: draft.content, summary: draft.summary })

/**
 * 说明行：回看补记的稿写那段对话的日期（依据的消息都没记时刻时，改说记忆梦境哪天回看时得出的，日期是运行那天）；
 * 新建的稿来自用户原话时说「你说过」，不说「推断」；更新的稿写哪条还是之前的内容，不是用户明说的只说可能变了。
 * 补充、补回的稿写运行那天整理时发现哪条缺了什么；回看补记交来的补回稿，内容来自对话，写哪天的对话提到。要改的那条已经不在时只说它不在了，不写替代名。
 */
function noteOf(t: Translate, item: Draft, now: number): string {
  const day = (ms: number) => formatCalendarDay(ms, now, t)
  const talk = item.conversationAt
  const ran = { date: day(item.runAt) }
  switch (item.draftKind) {
    case 'create': {
      const isStated = item.provenance === 'stated'
      if (talk === undefined) return t(isStated ? 'pending.draft.note.createStatedByRun' : 'pending.draft.note.createByRun', ran)
      return t(isStated ? 'pending.draft.note.createStated' : 'pending.draft.note.create', { date: day(talk) })
    }
    case 'corroborate': return talk !== undefined ? t('pending.draft.note.corroborate', { date: day(talk) }) : t('pending.draft.note.corroborateByRun', ran)
    case 'update': {
      if (item.target?.isGone === true) return t('pending.draft.note.updateGone', ran)
      const name = targetName(t, item)
      if (talk === undefined) return t('pending.draft.note.updateByRun', { ...ran, name })
      return t(item.provenance === 'stated' ? 'pending.draft.note.updateStated' : 'pending.draft.note.update', { date: day(talk), name })
    }
    case 'refine': case 'recovered':
      if (item.target?.isGone === true) return t('pending.draft.note.drillGone', ran)
      if (item.ref.source === 'review') {
        const name = targetName(t, item)
        return talk === undefined ? t('pending.draft.note.recoveredSaidByRun', { ...ran, name }) : t('pending.draft.note.recoveredSaid', { date: day(talk), name })
      }
      return t(`pending.draft.note.${item.draftKind}`, { ...ran, name: targetName(t, item) })
  }
}

/** 要补出处、要更新的那条在全局、运行在项目里（卡写「全局记忆」）。 */
function isGlobalTarget(item: Draft): boolean {
  // 补出处、更新的稿都带目标（服务端给出）
  return item.target!.scope.kind === 'global' && runScopeOf(item).kind !== 'global'
}

/**
 * 建议块：「建议」只写采纳做什么；「理由」只写说明行之外的信息，没有就不出这一行，同一句话不在卡上读两遍。
 * 新建：原话来的写和哪条接近、所以交给你定，建议放进全局的写采纳后先记在本项目；补出处：写内容不变；其余：模型写的理由。
 */
function DraftPlan({ item, now }: { item: Draft; now: number }) {
  const t = useT()
  const reasons = reasonsOf(t, item)
  return <PlanBlock suggestion={suggestionOf(t, item, now)} reason={reasons.length > 0 ? reasons.reduce((first, second) => t('conflict.twoSentences', { first, second })) : undefined} />
}

/** 「建议」那一句。补出处写补上哪天的对话（依据的消息没记时刻时写找到的那段），目标是全局记忆时写明。 */
function suggestionOf(t: Translate, item: Draft, now: number): string {
  switch (item.draftKind) {
    case 'create': return t('pending.draft.advice.create')
    case 'update': return t(isGlobalTarget(item) ? 'pending.draft.advice.updateGlobal' : 'pending.draft.advice.update')
    case 'refine': case 'recovered': return t(`pending.draft.advice.${item.draftKind}`)
    case 'corroborate': {
      const isGlobal = isGlobalTarget(item)
      const talk = item.conversationAt
      if (talk === undefined) return t(isGlobal ? 'pending.draft.advice.corroborateGlobalByRun' : 'pending.draft.advice.corroborateByRun')
      return t(isGlobal ? 'pending.draft.advice.corroborateGlobal' : 'pending.draft.advice.corroborate', { date: formatCalendarDay(talk, now, t) })
    }
  }
}

/** 「理由」的几句（按先后接起来）：只写为什么交给你，采纳的后果在卡底（afterOf）。 */
function reasonsOf(t: Translate, item: Draft): string[] {
  switch (item.draftKind) {
    case 'update': case 'refine': case 'recovered': return item.reason ? [item.reason] : []
    case 'corroborate': return [t('pending.draft.why.corroborate')]
    case 'create': {
      const { related } = item
      const near = item.provenance !== 'stated' ? []
        : related === undefined ? [t('pending.draft.why.nearUnknown')]
          : [t(related.relation === 'conflict' ? 'pending.draft.why.conflict' : 'pending.draft.why.near', { name: nameIn(t, runScopeOf(item), related) })]
      return [...near, ...(item.isGlobalCandidate === true ? [t('pending.draft.why.global')] : [])]
    }
  }
}

/** 卡底按钮左边的采纳后果：和已有记忆接近的原话新建稿两条都在、像是全局的仍记在本项目，两句都有时按这个顺序接起来；其余稿没有。 */
function afterOf(t: Translate, item: Draft): string | undefined {
  if (item.draftKind !== 'create') return undefined
  const notes = [
    ...(item.provenance === 'stated' ? [t('pending.draft.after.keepBoth')] : []),
    ...(item.isGlobalCandidate === true ? [t('pending.draft.after.global')] : []),
  ]
  return notes.length === 0 ? undefined : notes.reduce((first, second) => t('conflict.twoSentences', { first, second }))
}

/** 采纳做成后那一句：写下了什么。补出处的目标在全局、运行在项目里时另写全局的说法（全局那条名字读不到时写明）。 */
function adoptedText(t: Translate, item: Draft, name: string): string {
  switch (item.draftKind) {
    case 'update': return t('dreams.drafts.adopted.update', { name })
    case 'refine': return t('dreams.drafts.adopted.refine', { name })
    case 'recovered': return t('dreams.drafts.adopted.recovered', { name })
    case 'create': return t('dreams.drafts.adopted.create', { name })
    case 'corroborate': {
      const target = item.target!
      if (isGlobalTarget(item)) return target.name === undefined ? t('dreams.drafts.adopted.corroborateGlobalUnnamed') : t('dreams.drafts.adopted.corroborateGlobal', { name: target.name })
      return t('dreams.drafts.adopted.corroborate', { name: nameIn(t, runScopeOf(item), target) })
    }
  }
}

/** 采纳回目标改过、不在了时那一句：更新、补充、补回的稿写目标那条的名字。 */
function refusedText(t: Translate, item: Draft, outcome: 'stale' | 'gone'): string {
  if (isTargeted(item)) return t(outcome === 'stale' ? 'dreams.drafts.stale.drill' : 'dreams.drafts.gone.drill', { name: targetName(t, item) })
  return t(outcome === 'stale' ? 'dreams.drafts.stale' : 'dreams.drafts.gone')
}

/** 采纳写到的那一条在哪个范围：有目标的是目标所在的范围（可能是全局），新建的是运行所在的范围。 */
const writtenScope = (item: Draft): Scope => item.target?.scope ?? runScopeOf(item)

/** 运行所在的范围：稿归的范围里排第一个（契约保证至少有它）。 */
const runScopeOf = (item: Draft): Scope => item.scopes[0]!

/** 依据行：第一条节选，用户说的写「依据是你的原话」；不写是哪次对话、哪天（说明行已写日期）。 */
function Evidence({ item }: { item: Draft }) {
  const t = useT()
  const [first] = item.excerpts
  if (first === undefined) return null
  return (
    <p className="pm-draft-evidence">
      {t(first.speaker === 'user' ? 'dreams.drafts.evidence.user' : 'dreams.drafts.evidence.other')}
      {t('dreams.quoted', { text: first.text })}
    </p>
  )
}

/** 「对照原文」：目标那条现在的正文，默认收起。 */
function OriginalFold({ text }: { text: string }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const id = useId()
  return (
    <div>
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.drafts.original')}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen ? <p id={id} className="pm-draft-original">{text}</p> : null}
    </div>
  )
}

/**
 * 「其他处理」面板（只有能改稿的三种有）：直接处理一项「忽略」，常用要求「纠正内容」「补充信息」；生成发 draft-edit 带这份稿的引用，
 * 对照左栏是「梦境的稿」；「应用」发带改后稿的采纳。
 */
function DraftOther({ item, card, session, unavailable, onClose, onDismiss, onApply }: {
  item: Draft
  card: MemoryCardData
  session: CardProps<'dreams-draft'>['session']
  unavailable: string | undefined
  onClose: () => void
  onDismiss: () => void
  onApply: (draft: EditDraft) => void
}) {
  const t = useT()
  const options: Option[] = [{ id: 'dismiss', text: t('dreams.drafts.dismiss'), onPick: onDismiss }]
  return (
    <ModelEditPanel
      memories={[card]}
      base={{ content: card.content, summary: card.summary, name: card.name, tags: [] }}
      session={session}
      unavailable={unavailable}
      other={{ ask: t('dreams.drafts.ask'), options, requests: COMMON_REQUESTS.dreamDraft }}
      dreamDraft={item.ref}
      beforeLabel={t('dreams.drafts.compare.before')}
      onClose={onClose}
      onApply={onApply}
    />
  )
}

/** 稿卡的依据行、摘要行和展开的原文。 */
export const dreamDraftCss = `
.pm-draft-evidence { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-draft-summary { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-draft-original { margin: 6px 0 0; padding-left: 12px; font-size: 12px; line-height: 1.6; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
`
