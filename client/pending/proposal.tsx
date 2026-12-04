/**
 * 冲突卡的「其他处理」：写一句要求或点「直接处理」里的一项 → 借来的会话的模型按原文和要求出处理方案 → 看结论、说明和对照 → 点「应用」才落盘。
 * 垂直冲突（记忆和指令文件，只有一条记忆 left）同一套：直接处理是「以文件为准，删除这条」「改写这条记忆」（填要求）「都保留，不算冲突」「记成例外」，
 * 生成时带这一条的卡片版本，服务端按这条记忆对应的指令文件出方案。
 * - 直接处理按卡算（candidatesOf）：卡上能直接执行的裁决（保留 A / 保留 B / 新的替换旧的 / 都保留，不算冲突 / 记成例外，垂直是两个直接处理）不过模型，
 *   交回卡片走原来的裁决（原位确认，新的替换旧的先选留作当前的那条）；模型能融合时加「两者融合」，把要求填进文本框，可以接着改。
 * - 生成回 llm-unavailable：交给卡片（onUnavailable），卡片按拿不到模型收起输入区；没给的（垂直冲突）照旧在输入区写错误。
 * - 生成发 draft-proposal（只读，方案只在这个组件的内存里），带条目 id、要求、两条的卡片版本；「改要求」后再带此前的要求和上一份方案（只作参照）。
 *   服务端回的方案带依据版本，应用时原样带回，由卡片发 apply-proposal。
 * - 「停止」只是不再等：之后到达的结果按请求序号认出来丢掉。生成中只锁这块，别的卡照常可点。
 * - 两条在看方案或生成时被改了（视图带来新版本，或应用时服务端回 stale）：方案作废，回到写要求并写明原因，写过的要求留着。
 * - 同一时刻只展开一个输入区（RequestSlots，由列表给出）：在别的卡上点「其他处理」，这张写了内容先原位问要不要放弃，没写就直接换过去。
 */
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { CONFLICT_ACTION_VERDICTS, type ConflictDirectVerdict, type MemoryCard, type MemoryCommand, type ProposalAction, type RequestedProposal } from '../../src/gui/contract.ts'
import { interpret, refuseBeforeSend } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT } from '../i18n.tsx'
import type { Intent } from '../library/intents.ts'
import type { LocaleKey } from '../locales.ts'
import { AdviceNote } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { keepFocusInPlace, useReturnFocus } from '../ui/focus-return.ts'
import { Icon } from '../ui/Icon.tsx'
import { baseOf, draftOf } from './card-edit.ts'
import { closeOnEscape } from './edit-modes.tsx'
import { DraftCompare, ModelBusy, modelFailureOf, RequestBox, requestFootOf } from './model-edit.tsx'
import { RuleEditPlan } from './rule-edit.tsx'
import { askOf, placeholderOf } from './unified.tsx'
import { ACTION_LABEL, PlanDetail, PlanSection } from './suggestion.tsx'

type DraftCommand = Extract<MemoryCommand, { cmd: 'draft-proposal' }>
type Previous = NonNullable<DraftCommand['previous']>
/** 常用处理里交回卡片的直接处理（不过模型）。横向的「新的替换旧的」由卡片再选留作当前的那条。 */
export type DirectVerdict = 'keep-left' | 'keep-right' | 'not-conflict' | 'exception' | 'as-versions'

const { horizontal, vertical } = CONFLICT_ACTION_VERDICTS

/** 横向冲突类卡片直接裁决的按钮名：「其他处理」里的直接处理（输入区和不能交给模型时的那一排）同用。 */
export const DIRECT_LABEL = {
  'keep-left': 'pending.conflict.keepA',
  'keep-right': 'pending.conflict.keepB',
  'as-versions': 'pending.conflict.asVersions',
  'not-conflict': 'pending.conflict.notConflict',
  'exception': 'pending.conflict.exception',
} as const satisfies Record<ConflictDirectVerdict, LocaleKey>

/** 横向冲突类卡片的常用处理，按显示顺序：保留 A、保留 B、「两者融合」（填要求）、新的替换旧的、都保留不算冲突、记成例外。 */
const HORIZONTAL_CANDIDATES = [
  { id: horizontal.keepA, label: DIRECT_LABEL['keep-left'] },
  { id: horizontal.keepB, label: DIRECT_LABEL['keep-right'] },
  { id: 'merge', label: 'pending.proposal.merge', template: 'pending.proposal.merge.template' },
  { id: horizontal.asVersions, label: DIRECT_LABEL['as-versions'] },
  { id: horizontal.notConflict, label: DIRECT_LABEL['not-conflict'] },
  { id: horizontal.exception, label: DIRECT_LABEL.exception },
] as const satisfies readonly Intent[]

/** 一张横向冲突类卡片的常用处理：取它能直接执行的裁决（direct），模型能融合（actions 含 merge）时加「两者融合」，顺序不变。 */
export function candidatesOf(direct: readonly ConflictDirectVerdict[], actions: readonly ProposalAction[]): readonly Intent[] {
  return HORIZONTAL_CANDIDATES.filter(c => (c.id === 'merge' ? actions.includes('merge') : direct.includes(c.id)))
}

/** 垂直冲突的常用处理：「以文件为准，删除这条」、「改写这条记忆」（填要求）、都保留不算冲突、记成例外（后两个同横向，不过模型）。 */
export const VERTICAL_CANDIDATES = [
  { id: vertical.keepBaseline, label: 'pending.vertical.delete' },
  { id: 'rewrite', label: 'pending.vertical.rewrite', template: 'pending.vertical.rewrite.template' },
  { id: vertical.notConflict, label: 'pending.conflict.notConflict' },
  { id: vertical.exception, label: 'pending.conflict.exception' },
] as const satisfies readonly Intent[]

const DIRECT_VERDICTS: readonly string[] = [horizontal.keepA, horizontal.keepB, horizontal.asVersions, horizontal.notConflict, horizontal.exception]
const isVerdict = (id: string): id is DirectVerdict => DIRECT_VERDICTS.includes(id)

type Phase =
  /** notice：方案因两条被改过而作废的说明；error：这次没生成成。 */
  | { kind: 'ask'; error?: string; notice?: string }
  | { kind: 'busy' }
  | { kind: 'result'; proposal: RequestedProposal }
  | { kind: 'infeasible'; reason: string }

export function ProposalRequest({ decisionId, left, right, candidates, example, session, unavailable, isHidden, voided, discardAsk, onClose, onPick, onApply, onRefused, onDirtyChange, onUnavailable, onProposalChange, applyBlocked }: {
  decisionId: string
  /** 垂直冲突只有这一条（right 缺省）。 */
  left: MemoryCard
  right?: MemoryCard | undefined
  /** 常用处理（横向冲突类卡片用 candidatesOf 按卡算，垂直冲突是 VERTICAL_CANDIDATES）。 */
  candidates: readonly Intent[]
  /** 要求框占位里跟的例子（按卡种）。 */
  example: LocaleKey
  session: BorrowedSession
  /** 卡片的忙状态（应用中、等确认）。 */
  unavailable: string | undefined
  /** 点了常用处理的直接处理、卡片正在原位确认：这块先藏起来，写的要求留着，取消后原样回来。 */
  isHidden: boolean
  /** 应用时服务端回 stale 的次数：变了就作废手上的方案。 */
  voided: number
  /** 别的卡想展开输入区、这块写了内容时，卡片给的原位确认。 */
  discardAsk?: ReactNode
  onClose: () => void
  onPick: (verdict: DirectVerdict) => void
  onApply: (proposal: RequestedProposal) => void
  onRefused: () => void
  onDirtyChange: (isDirty: boolean) => void
  /** 生成回 llm-unavailable：卡片按拿不到模型处理。不给时在输入区写错误。 */
  onUnavailable?: () => void
  /** 手上的方案换了（生成出来、作废、改要求）：垂直卡按它决定标题下那一句。 */
  onProposalChange?: (proposal: RequestedProposal | undefined) => void
  /** 卡片判定不能再应用的那一份方案（改指令文件那一句的应用失败过）：这份不给「应用」，换了新方案再判断。 */
  applyBlocked?: RequestedProposal | undefined
}) {
  const t = useT()
  const id = useId()
  const gateway = useGateway()
  const isVertical = right === undefined
  const memories = right === undefined ? [left] : [left, right]
  // 展开时才问借来的会话用哪个模型（每个会话只问一次）
  const model = gateway.useModel(session)
  const [phase, setPhase] = useState<Phase>({ kind: 'ask' })
  const [request, setRequest] = useState('')
  /** 此前每一轮写过的要求，按先后：「改要求」后带上，前几轮说过的不丢。 */
  const [priorRequests, setPriorRequests] = useState<string[]>([])
  /** 上一份方案（「改要求」的起点）；做不到的那轮没有方案，沿用更早的一份。 */
  const [previous, setPrevious] = useState<Previous | undefined>(undefined)
  /** 正在等的那次请求的序号：停止、作废、收起后序号前进，旧请求的结果对不上号就丢掉。 */
  const seq = useRef(0)
  useEffect(() => () => { seq.current += 1 }, [])
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)

  const current = phase.kind === 'result' ? phase.proposal : undefined
  const proposalChange = useRef(onProposalChange)
  proposalChange.current = onProposalChange
  useEffect(() => { proposalChange.current?.(current) }, [current])
  useEffect(() => () => { proposalChange.current?.(undefined) }, [])

  const isDirty = request.trim() !== '' || phase.kind !== 'ask' || previous !== undefined || priorRequests.length > 0
  const dirtyChange = useRef(onDirtyChange)
  dirtyChange.current = onDirtyChange
  useEffect(() => { dirtyChange.current(isDirty) }, [isDirty])
  useEffect(() => () => { dirtyChange.current(false) }, [])

  // 两条被改过：在等的、手上的方案都作废，回到写要求并写明原因；上一份方案是按旧内容出的，不再带
  const invalidate = () => {
    seq.current += 1
    setPrevious(undefined)
    setPhase(prev => (prev.kind === 'ask' ? prev : { kind: 'ask', notice: t(isVertical ? 'pending.vertical.stale' : 'pending.proposal.stale') }))
  }
  const target = memories.map(m => `${m.id}@${m.updatedAt}@${m.digest ?? ''}`).join('|')
  const lastTarget = useRef(target)
  useEffect(() => {
    if (lastTarget.current === target) return
    lastTarget.current = target
    invalidate()
  }, [target])
  const lastVoided = useRef(voided)
  useEffect(() => {
    if (lastVoided.current === voided) return
    lastVoided.current = voided
    invalidate()
  }, [voided])

  const generate = () => {
    if (session.kind !== 'ready') return
    const text = request.trim()
    if (text === '') return
    const command: DraftCommand = {
      cmd: 'draft-proposal', decisionId, request: text, bases: right === undefined ? [baseOf(left)] : [baseOf(left), baseOf(right)],
      ...(priorRequests.length > 0 ? { priorRequests } : {}),
      ...(previous !== undefined ? { previous } : {}),
    }
    // 命令文本会进借用会话的日志：要求、此前的要求、上一份方案里有高危密钥就不发
    const refused = refuseBeforeSend(command)
    if (refused !== undefined) { setPhase({ kind: 'ask', error: refused.isLocalized ? t(refused.detail) : refused.detail }); return }
    const mine = ++seq.current
    keepFocusInPlace()
    setPhase({ kind: 'busy' })
    void gateway.execute(session.sessionId, command).then((r) => {
      if (mine !== seq.current) return
      if (!r.ok) {
        if (r.code === 'stale') { invalidate(); return }
        if (r.code === 'llm-unavailable' && onUnavailable !== undefined) { onUnavailable(); return }
        // 条目已在别处处理：输入区一并关掉
        if (interpret(command, r).kind === 'handled-elsewhere') { onClose(); onRefused(); return }
        setPhase({ kind: 'ask', error: modelFailureOf(command, r, t) })
        return
      }
      if (r.infeasible !== undefined) { setPhase({ kind: 'infeasible', reason: r.infeasible.reason }); return }
      if (r.proposal === undefined) { setPhase({ kind: 'ask', error: t('pending.model.invalid') }); return }
      setPhase({ kind: 'result', proposal: r.proposal })
    })
  }
  const stop = () => {
    seq.current += 1
    setPhase({ kind: 'ask' })
  }
  const again = () => {
    const text = request.trim()
    if (text !== '') setPriorRequests(prior => [...prior, text])
    if (phase.kind === 'result') {
      const { action, reason, ops, ruleEdit } = phase.proposal
      setPrevious({ action, reason, ops, ...(ruleEdit !== undefined ? { ruleEdit } : {}) })
    }
    setRequest('')
    setPhase({ kind: 'ask' })
  }

  const className = phase.kind === 'result' ? 'pm-edit pm-proposal pm-model-result' : 'pm-edit pm-proposal'
  let body: ReactNode
  if (phase.kind === 'busy') {
    body = <ModelBusy label={t('pending.proposal.busy')} onStop={stop} />
  } else if (phase.kind === 'ask') {
    const foot = requestFootOf(model, request.trim() === '', t, undefined, 'pending.unified.emptyRequest')
    // 上面的说明行已经写了「先给你看结果再决定」：这里只说用哪个模型（拿不到模型时写原因），没拿到模型名就不写；要求空着不另写提示
    const hint = model.status === 'unavailable' ? foot.hint : model.status === 'ready' && model.model !== undefined ? t('pending.proposal.hint', { model: model.model }) : ''
    body = (
      <>
        {phase.notice !== undefined ? <p className="pm-proposal-notice" role="status">{phase.notice}</p> : null}
        <RequestBox
          id={id}
          label={askOf(memories.length, t)}
          value={request}
          onChange={setRequest}
          intents={candidates}
          intentsLabel={t('pending.unified.direct')}
          templatesLabel={t('pending.unified.commonRequests')}
          onPick={(picked) => { if (isVerdict(picked)) onPick(picked) }}
          unavailable={unavailable}
          placeholder={placeholderOf(example, t)}
        />
        <p className="pm-model-note"><Icon name="info" size={14} /><span>{t(isVertical ? 'pending.vertical.note' : 'pending.proposal.note')}</span></p>
        {phase.error !== undefined ? <p className="pm-pending-error" role="alert">{phase.error}</p> : null}
        <div className="pm-edit-foot">
          <span className="pm-edit-hint">{hint}</span>
          <Button variant="ghost" unavailable={unavailable} onClick={onClose}>{t('pending.cancel')}</Button>
          <Button variant="primary" unavailable={unavailable ?? foot.blocked} onClick={generate}>{t('pending.unified.handOff')}</Button>
        </div>
      </>
    )
  } else {
    body = (
      <>
        {phase.kind === 'result'
          ? <ProposalView proposal={phase.proposal} left={left} right={right} />
          : (
            <p className="pm-suggestion-line">
              <strong className="pm-suggestion-title">{t('pending.proposal.infeasible')}</strong>
              <span>{phase.reason}</span>
            </p>
          )}
        <div className="pm-edit-foot">
          <span className="pm-edit-hint" />
          <Button variant="ghost" unavailable={unavailable} onClick={onClose}>{t('pending.cancel')}</Button>
          <Button unavailable={unavailable} onClick={again}>{t('pending.proposal.again')}</Button>
          {phase.kind === 'result' && phase.proposal !== applyBlocked
            ? <Button variant="primary" unavailable={unavailable} onClick={() => { onApply(phase.proposal) }}>{t('pending.model.apply')}</Button>
            : null}
        </div>
      </>
    )
  }
  // 输入区被候选项的原位确认盖住时，「要不要放弃」的询问照样要看得见：放到隐藏的容器外面
  return (
    <>
      {isHidden === true ? discardAsk : null}
      {/* 命令在途或等确认时 Esc 不收起（同「取消」不可用）；生成中照样收起，丢掉这次生成 */}
      <div ref={root} className={className} hidden={isHidden} onKeyDown={closeOnEscape(onClose, unavailable !== undefined)}>
        {isHidden === true ? null : discardAsk}
        {body}
      </div>
    </>
  )
}

/**
 * 一份方案：「建议：」加粗的结论，下面一句去向；「理由：」模型的说明；之后是对照或正文框（占整块宽度）。
 * 融合写清写进哪条、和原文对照，留一条写另一条的去向、留下那条的正文，都保留一句话。
 * 垂直冲突：改写写明写回这条、和原文对照，删除、都保留各一句话；改指令文件里的一句同建议块（rule-edit.tsx），下面一句应用后的去向。
 */
function ProposalView({ proposal, left, right }: { proposal: RequestedProposal; left: MemoryCard; right: MemoryCard | undefined }) {
  const t = useT()
  if (proposal.action === 'edit-rule' && proposal.ruleEdit !== undefined) {
    return (
      <>
        <RuleEditPlan ruleEdit={proposal.ruleEdit} reason={proposal.reason} />
        <AdviceNote label="note">{t('pending.ruleEdit.applyNote', { file: proposal.ruleEdit.fileName })}</AdviceNote>
      </>
    )
  }
  const edit = proposal.ops.find(op => op.kind === 'edit')
  const kept = proposal.action === 'keep-a' ? left : proposal.action === 'keep-b' ? right : undefined
  const draftOfEdit = edit?.kind === 'edit' ? { content: edit.content, name: edit.name, summary: edit.summary, tags: edit.tags } : undefined
  /** 「建议：」下面的一句。 */
  let note: string | undefined
  /** 「理由：」之后的对照或正文框。 */
  let detail: ReactNode = null
  if (proposal.action === 'rewrite' && draftOfEdit !== undefined) {
    note = t('pending.suggestion.rewriteInto')
    detail = <DraftCompare memories={[left]} base={draftOf(left)} draft={draftOfEdit} />
  } else if (proposal.action === 'delete') {
    note = t('pending.vertical.deleteNote')
  } else if (proposal.action === 'keep-both' && right === undefined) {
    note = t('pending.vertical.keepBothNote')
  } else if (proposal.action === 'merge' && draftOfEdit !== undefined && edit?.kind === 'edit' && right !== undefined) {
    const keeper = edit.memoryId === right.id ? right : left
    note = t('pending.suggestion.mergeInto', keeper === right ? { keep: 'B', drop: 'A' } : { keep: 'A', drop: 'B' })
    detail = <DraftCompare memories={[keeper]} base={draftOf(keeper)} draft={draftOfEdit} />
  } else if (kept !== undefined) {
    note = t('pending.proposal.dropNote', { drop: kept === left ? right?.name ?? 'B' : left.name })
    detail = <div className="pm-model-body"><p className="pm-model-text">{kept.content}</p></div>
  } else if (proposal.action === 'keep-both') {
    note = t('pending.proposal.keepBothNote')
  }
  return (
    <div className="pm-plan">
      <PlanSection label="pending.plan.suggestion" after={note !== undefined ? <p className="pm-suggestion-into">{note}</p> : undefined}>
        <strong className="pm-plan-lead">{t(ACTION_LABEL[proposal.action])}</strong>
      </PlanSection>
      <PlanSection label="pending.plan.why">{proposal.reason}</PlanSection>
      {detail !== null ? <PlanDetail>{detail}</PlanDetail> : null}
    </div>
  )
}

/** 同一时刻只展开一个补充要求的输入区：开着哪一条、哪一条在等这张放弃（写了内容才问）。 */
export interface RequestSlots {
  openId: string | undefined
  waitingId: string | undefined
  want(decisionId: string): void
  close(decisionId: string): void
  report(decisionId: string, isDirty: boolean): void
  /** 放弃开着那张写的内容，换到在等的那张。 */
  discard(): void
  keep(): void
}

export function useRequestSlots(): RequestSlots {
  const [state, setState] = useState<{ openId?: string; waitingId?: string }>({})
  /** 写了内容的那几张（只在点击时读，不必触发重画）。 */
  const dirty = useRef(new Set<string>())
  const actions = useMemo(() => ({
    want(decisionId: string) {
      setState(s => (s.openId === undefined || s.openId === decisionId || !dirty.current.has(s.openId) ? { openId: decisionId } : { ...s, waitingId: decisionId }))
    },
    close(decisionId: string) {
      dirty.current.delete(decisionId)
      setState(s => (s.openId === decisionId ? {} : s.waitingId === decisionId ? { openId: s.openId } : s))
    },
    report(decisionId: string, isDirty: boolean) {
      if (isDirty) dirty.current.add(decisionId)
      else dirty.current.delete(decisionId)
    },
    discard() {
      setState(s => (s.waitingId === undefined ? s : { openId: s.waitingId }))
    },
    keep() {
      setState(s => ({ openId: s.openId }))
    },
  }), [])
  return useMemo(() => ({ openId: state.openId, waitingId: state.waitingId, ...actions }), [state, actions])
}

/** 由列表给出；不在列表里（单独渲染一张卡）时各卡自管。 */
export const RequestSlotsContext = createContext<RequestSlots | undefined>(undefined)

/**
 * 这张卡的输入区：开没开、要不要原位问放弃。canRequest 是卡片此刻能不能交给模型：变成不能时输入区随之卸载，
 * 占着的位置一并让出来，之后又能了也不自己弹开。输入区开着时变成不能先告诉 onBlocked（卡片在展开时才问到拿不到模型的，
 * 换成不能交给模型时的那一排直接处理）。
 */
export function useRequestSlot(decisionId: string, canRequest: boolean, onBlocked?: () => void) {
  const shared = useContext(RequestSlotsContext)
  const local = useRequestSlots()
  const slots = shared ?? local
  const latest = useRef(slots)
  latest.current = slots
  const blocked = useRef(onBlocked)
  blocked.current = onBlocked
  // 卡片换成结果卡、离开页面：这张占着的位置让出来
  useEffect(() => () => { latest.current.close(decisionId) }, [decisionId])
  useEffect(() => {
    if (canRequest) return
    if (latest.current.openId === decisionId) blocked.current?.()
    latest.current.close(decisionId)
  }, [canRequest, decisionId])
  const isOpen = slots.openId === decisionId
  return {
    isOpen,
    isAskingDiscard: isOpen && slots.waitingId !== undefined,
    open() { slots.want(decisionId) },
    close() { slots.close(decisionId) },
    report(isDirty: boolean) { slots.report(decisionId, isDirty) },
    discard: slots.discard,
    keep: slots.keep,
  }
}

export const proposalCss = `
.pm-proposal-notice { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
/* 收起时（原位确认、选版本、生成建议期间）不显示但不卸载：.pm-edit 的 display 会盖过 hidden 属性 */
.pm-proposal[hidden] { display: none; }
`
