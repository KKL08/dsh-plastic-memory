/**
 * 处理卡的建议块（见词表「处理建议」「处理卡」）：有建议时写「建议：」加粗的结论、「理由：」一句理由，融合、改写时带稿、写进哪条和原位对照；
 * 没有建议时写原因，能补的给「给出建议」（失败、模型判断不了之后是「再试一次」）。采纳和直接处理的按钮在块外（cards.tsx HorizontalActions）；
 * 采纳时这份建议已失效，卡片把它当作没有建议，并经 notice 写明原因。冲突卡之外的卡型以后各给结论文案。
 * 模型判断不了哪条对时如实写明加它说的理由，不按错误显示：不给结论，由用户用下面的按钮自己定。
 * 「给出建议」发 suggest：服务端生成后写进账本、重写视图，建议跟着视图来，命令结果只说成没成。生成中只锁这一块。
 * 「停止」只是不再等：已经发出的这一条照常生成、写进账本，稍后跟着视图出现；之后到达的结果按请求序号认出来丢掉。换了会话同样作废在途请求、清掉本地状态。
 * 体检之后的后续段正在给这一条排队或生成时（视图带「正在生成」标记），写「正在生成建议……」、不给按钮也不给「停止」：那一段不归这张卡管，生成完建议跟着视图来。
 * 页面加载时不问模型（问一次会在借来的会话日志里留一条记录）：只读这个会话已知的模型状态（别处问过才有），此外点过之后服务端回 llm-unavailable 才知道拿不到。
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { MemoryCard, MemoryCommand, NoSuggestion, PendingItem, ProposalAction, Suggestion } from '../../src/gui/contract.ts'
import { ErrorLine } from '../command/confirm.tsx'
import { interpret } from '../command/protocol.ts'
import type { ReasonText } from '../command/reason.ts'
import { causeText } from '../checkup/cause.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { Button } from '../ui/Button.tsx'
import { keepFocusInPlace } from '../ui/focus-return.ts'
import { Icon } from '../ui/Icon.tsx'
import type { TodoItem } from './items.ts'
import { DraftCompare, ModelBusy, modelFailureOf } from './model-edit.tsx'
import { RuleEditPlan } from './rule-edit.tsx'

/** 处理建议结论的显示名：记忆页的建议块和右侧栏的冲突行同用。 */
export const ACTION_LABEL = {
  'merge': 'pending.suggestion.action.merge',
  'keep-a': 'pending.suggestion.action.keepA',
  'keep-b': 'pending.suggestion.action.keepB',
  'keep-both': 'pending.suggestion.action.keepBoth',
  'rewrite': 'pending.suggestion.action.rewrite',
  'delete': 'pending.suggestion.action.delete',
  'edit-rule': 'pending.suggestion.action.editRule',
} as const satisfies Record<ProposalAction, LocaleKey>

/**
 * 本地状态：idle 照视图显示；busy 命令在途；waiting 命令成功、等视图带来建议（signature 是点击时视图里没有建议的原因，变了就不再等）；
 * failed 命令失败的原话或文案，视图里的原因变了就让给视图；unavailable 服务端说这个会话拿不到模型，不再给按钮。换了会话都清掉。
 */
type Phase =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'waiting'; signature: string }
  | { kind: 'failed'; error: ReasonText; signature: string }
  | { kind: 'unavailable' }

/** 命令成功后等视图带来建议的上限：视图通常随命令结果一起到。 */
export const WAIT_FOR_VIEW_MS = 5000

const signatureOf = (none: NoSuggestion | undefined) => JSON.stringify(none ?? null)

/** 没生成成的原因写成一句：模型错误按宿主错误码、再按种类（同体检的原因文案），稿里带进密钥单独一句。 */
function failureText(cause: NonNullable<NoSuggestion['cause']>, t: Translate): string {
  if (cause.kind === 'secret-in-draft') return t('pending.suggestion.secretInDraft')
  return causeText({ kind: cause.kind, ...(cause.hostCode !== undefined ? { hostCode: cause.hostCode } : {}) }, t)
}

export function SuggestionBlock({ decisionId, left, right, suggestion, noSuggestion, isGenerating = false, notice, isDreamsPending = false, session, onRefused, canGenerate = true, isModelGone = false, onUnavailable, onBusyChange, blocked, onRequest, isRequesting = false, requestUnavailable, consequence }: {
  decisionId: string
  /** A、B 两条（视图里的卡片），融合稿写进哪条、对照的原文按它们找；垂直冲突只有这一条（left）。 */
  left: MemoryCard
  right?: MemoryCard | undefined
  suggestion: Suggestion | undefined
  noSuggestion: NoSuggestion | undefined
  /** 体检之后的后续段正在给这一条生成（视图里的「正在生成」标记）。 */
  isGenerating?: boolean
  /** 没有建议时代替原因写的一句（采纳时建议已失效）：标题改成「这次没有建议」，读屏会念出来。 */
  notice?: string | undefined
  /** 记忆梦境下一轮会处理这一对：只是还没生成过建议时，说明行换成梦境那一句（其余原因照写）。 */
  isDreamsPending?: boolean
  session: BorrowedSession
  /** 这一条已在别处处理（条目不在了、正被认领）。 */
  onRefused: () => void
  /** 卡片能不能交给模型生成（card-edit.ts canHandToModel）：不能时不给「给出建议」，只写原因。 */
  canGenerate?: boolean
  /** 卡片上别的请求回过拿不到模型：原因按拿不到模型写。 */
  isModelGone?: boolean
  /** 「给出建议」回 llm-unavailable：告诉卡片。 */
  onUnavailable?: () => void
  /** 单卡生成在途（发出到视图带来建议或不再等）的开始和结束：卡片在生成中不出别的入口。 */
  onBusyChange?: (isBusy: boolean) => void
  /** 卡片不能交给模型时的原因（cards.tsx blockedReasonOf）：没有建议时写在说明行。 */
  blocked?: string | undefined
  /**
   * 没有建议、能交给模型时，说明行下面一行是「给出建议」「其他处理」（卡片自己的按钮行这时不出）。onRequest 是「其他处理」；
   * 输入区开着（isRequesting）时这一行不出，免得方案生成中还能点「给出建议」。
   */
  onRequest?: () => void
  isRequesting?: boolean
  /** 「其他处理」暂不可用的原因（命令在途等）。 */
  requestUnavailable?: string | undefined
  /** 按建议处理之后会怎样（哪条去哪）：写在「建议：」下面一行。 */
  consequence?: string | undefined
}) {
  const t = useT()
  const gateway = useGateway()
  const model = gateway.useModel(session, { shouldAsk: false })
  const isBatchCurrent = useContext(BatchSuggesting) === decisionId
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  /** 正在等的那次请求的序号：停止、换会话、卸载后序号前进，旧请求的结果对不上号就丢掉。 */
  const seq = useRef(0)
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  useEffect(() => () => {
    seq.current += 1
    setPhase({ kind: 'idle' })
  }, [sessionId])
  const signature = signatureOf(noSuggestion)
  /** 此刻视图里没有建议的原因：命令结果到达时和点击时的比，变了就让给视图。 */
  const latestSignature = useRef(signature)
  latestSignature.current = signature
  // 视图换了（建议来了、原因变了）：在等的、本地写的失败都让给视图
  useEffect(() => {
    setPhase(prev => ((prev.kind === 'waiting' || prev.kind === 'failed') && (suggestion !== undefined || prev.signature !== signature) ? { kind: 'idle' } : prev))
  }, [signature, suggestion])
  // 命令还没回来、建议已由视图先带到：照建议显示，不再等这次的结果
  useEffect(() => {
    if (suggestion === undefined) return
    seq.current += 1
    setPhase(prev => (prev.kind === 'busy' ? { kind: 'idle' } : prev))
  }, [suggestion])
  // 命令成功而视图一直没变（建议刚写完，两条又被改了，它在视图里已不算数）：等够时间回到可以再点的样子
  const isWaiting = phase.kind === 'waiting'
  const isBusy = phase.kind === 'busy' || isWaiting
  const busyChange = useRef(onBusyChange)
  busyChange.current = onBusyChange
  useEffect(() => { busyChange.current?.(isBusy) }, [isBusy])
  // 生成中建议块卸载（成员读不到了）：告诉卡片不再生成
  useEffect(() => () => { busyChange.current?.(false) }, [])
  useEffect(() => {
    if (!isWaiting) return
    const timer = setTimeout(() => { setPhase(prev => (prev.kind === 'waiting' ? { kind: 'idle' } : prev)) }, WAIT_FOR_VIEW_MS)
    return () => { clearTimeout(timer) }
  }, [isWaiting])

  if (suggestion !== undefined) return <SuggestionView suggestion={suggestion} left={left} right={right} consequence={consequence} />
  if (noSuggestion === undefined) return null
  const isVertical = right === undefined

  const generate = () => {
    if (session.kind !== 'ready') return
    const command: MemoryCommand = { cmd: 'suggest', decisionId }
    const mine = ++seq.current
    const clicked = signature
    keepFocusInPlace()
    setPhase({ kind: 'busy' })
    void gateway.execute(session.sessionId, command).then((r) => {
      if (mine !== seq.current) return
      // 等结果期间视图已经换了（别处生成完、记下了失败或判断不了）：照视图显示，不再等、不再写本地的错误
      const isViewChanged = latestSignature.current !== clicked
      if (r.ok) { setPhase(isViewChanged ? { kind: 'idle' } : { kind: 'waiting', signature: clicked }); return }
      if (r.code === 'llm-unavailable') { setPhase({ kind: 'unavailable' }); onUnavailable?.(); return }
      // 认领不到只是这次没写进去，条目还在：回到可以再点的样子
      if (r.code === 'claimed') { setPhase({ kind: 'idle' }); return }
      if (interpret(command, r).kind === 'handled-elsewhere') { setPhase({ kind: 'idle' }); onRefused(); return }
      setPhase(isViewChanged ? { kind: 'idle' } : { kind: 'failed', error: modelFailureOf(command, r, t), signature: clicked })
    })
  }
  const stop = () => {
    seq.current += 1
    setPhase({ kind: 'idle' })
  }

  if (phase.kind === 'busy' || phase.kind === 'waiting') {
    return <div className="pm-suggestion"><ModelBusy label={t('pending.suggestion.busy')} onStop={stop} /></div>
  }
  // 生成中优先于失效提示：只写正在生成，不给「给出建议」
  if (isGenerating || isBatchCurrent) {
    return (
      <div className="pm-suggestion">
        <div className="pm-model-busy" role="status"><span className="pm-model-dot" aria-hidden="true" /><span>{t('pending.suggestion.busy')}</span></div>
      </div>
    )
  }
  // 没有建议：说明是一行文字（不放进带底色的建议块），能交给模型时下面一行「给出建议」「其他处理」
  if (noSuggestion.code === 'has-secret') {
    const text = isVertical ? t('pending.suggestion.secretVertical')
      : left.hasSecret === true && right?.hasSecret === true ? t('pending.suggestion.secretBoth')
        : t('pending.suggestion.secret', { side: left.hasSecret === true ? 'A' : 'B' })
    return (
      <div className="pm-suggestion-none">
        <p className="pm-suggestion-line">
          <strong className="pm-suggestion-title">{t('pending.suggestion.none')}</strong>
          <span>{text}</span>
        </p>
      </div>
    )
  }
  const isUnavailable = model.status === 'unavailable' || phase.kind === 'unavailable' || isModelGone
  const isUndecided = noSuggestion.code === 'undecided'
  // 不能交给模型的原因（blocked）排在视图给的原因之后：失效提示、模型判断不了的理由照常写，原因另起一行
  const specific = notice ?? (isUndecided ? noSuggestion.reason : blocked !== undefined ? blocked
    : isUnavailable ? t('pending.model.unavailable')
      : noSuggestion.code === 'failed' && noSuggestion.cause !== undefined ? t('pending.suggestion.failed', { reason: failureText(noSuggestion.cause, t) })
        : phase.kind === 'failed' ? null
          : noSuggestion.code === 'quota-exhausted' ? t('pending.suggestion.quotaExhausted')
            : noSuggestion.code === 'no-baseline' ? t('pending.suggestion.noBaseline') : undefined)
  const reason = specific === null ? undefined : specific ?? t(isVertical ? 'pending.suggestion.notGeneratedVertical' : 'pending.suggestion.notGenerated')
  // 只是还没生成过建议（没有更具体的原因）时，梦境那一句替掉「这条还没有建议」；有更具体的原因时原因照写，梦境那句另起一行
  const isDreamsLine = isDreamsPending && specific === undefined
  const isRetry = phase.kind === 'failed' || noSuggestion.code === 'failed' || isUndecided
  return (
    <div className="pm-suggestion-none">
      {isDreamsLine
        ? <p className="pm-suggestion-line">{t('pending.dreams.pending')}</p>
        : (
          <p className="pm-suggestion-line" role={notice !== undefined ? 'status' : undefined}>
            <strong className="pm-suggestion-title">{t(notice !== undefined ? 'pending.suggestion.none' : isUndecided ? 'pending.suggestion.undecided' : 'pending.suggestion.missing')}</strong>
            {reason !== undefined ? <span>{reason}</span> : null}
          </p>
        )}
      {blocked !== undefined && reason !== blocked ? <p className="pm-suggestion-line">{blocked}</p> : null}
      {phase.kind === 'failed' ? <ErrorLine error={phase.error} /> : null}
      {isDreamsPending && !isDreamsLine ? <p className="pm-suggestion-line">{t('pending.dreams.pending')}</p> : null}
      {isUnavailable || !canGenerate || isRequesting
        ? null
        : (
          <div className="pm-unified-actions">
            {onRequest !== undefined ? <Button unavailable={requestUnavailable} onClick={onRequest}>{t('pending.unified.other')}</Button> : null}
            <Button variant="primary" unavailable={session.kind === 'ready' ? undefined : t('session.none.hint')} onClick={generate}>
              <Icon name="sparkle" size={14} />{t(isRetry ? 'pending.suggestion.retry' : 'pending.suggestion.generate')}
            </Button>
          </div>
        )}
    </div>
  )
}

/** 「全部补上」此刻正在给哪一条生成：那张卡的建议块照「正在生成」显示，不再给自己的按钮。 */
export const BatchSuggesting = createContext<string | undefined>(undefined)

type ConflictItem = Extract<PendingItem, { kind: 'conflict-horizontal' | 'conflict-vertical' }>

/**
 * 「全部补上」要补的一条：等你决定里的冲突，记忆都读得出，视图写着还没有建议（没生成、上次失败、自动体检名额用完），
 * 体检之后的后续段也没在生成它。垂直冲突读不到指令文件（缺基线）的不算：单卡上同样不给「给出建议」。
 */
export function isMissingSuggestion(item: TodoItem): item is ConflictItem {
  if (item.level !== 'your-call') return false
  if (item.kind !== 'conflict-horizontal' && item.kind !== 'conflict-vertical') return false
  if (item.kind === 'conflict-horizontal' ? item.left === null || item.right === null : item.memory === null) return false
  if (item.suggestion !== undefined || item.isGeneratingSuggestion === true) return false
  const code = item.noSuggestion?.code
  return code === 'not-generated' || code === 'failed' || code === 'quota-exhausted'
}

type BatchPhase = { kind: 'idle' } | { kind: 'running'; at: number; total: number } | { kind: 'unavailable' }

/**
 * 「等你决定」分区标题下的一行：两条以上没有建议时写「{N} 条还没有建议 · 全部补上」。
 * 点了按点击那一刻的这些条目依次发 suggest（一条回来再发下一条），行内写进度和「停止」；轮到时已经不缺建议的（处理掉了、别处生成了）跳过。
 * 「停止」同单卡：只是不再等、不再发下一条，已经发出的那条照常生成、写进账本；已生成的都留着。换了会话、离开页面同样停下。
 * 当前会话已知拿不到模型时不显示；发出去才知道拿不到（llm-unavailable）就停下，行内写原因。
 */
export function SuggestAll({ items, session, onCurrent }: {
  /** 此刻视图里缺建议的条目（isMissingSuggestion）。 */
  items: readonly ConflictItem[]
  session: BorrowedSession
  /** 正在给哪一条生成（没有在生成时 undefined）。 */
  onCurrent: (decisionId: string | undefined) => void
}) {
  const t = useT()
  const gateway = useGateway()
  const model = gateway.useModel(session, { shouldAsk: false })
  const [phase, setPhase] = useState<BatchPhase>({ kind: 'idle' })
  const seq = useRef(0)
  const current = useRef(onCurrent)
  current.current = onCurrent
  /** 此刻还缺建议的条目：轮到某条时它已不在里面就跳过。 */
  const missing = useRef(items)
  missing.current = items
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  useEffect(() => () => {
    seq.current += 1
    setPhase({ kind: 'idle' })
    current.current(undefined)
  }, [sessionId])

  const run = async () => {
    if (session.kind !== 'ready') return
    const ids = items.map(item => item.decisionId)
    const mine = ++seq.current
    keepFocusInPlace()
    for (const [index, decisionId] of ids.entries()) {
      if (mine !== seq.current) return
      if (!missing.current.some(item => item.decisionId === decisionId)) continue
      setPhase({ kind: 'running', at: index + 1, total: ids.length })
      current.current(decisionId)
      const r = await gateway.execute(session.sessionId, { cmd: 'suggest', decisionId })
      if (mine !== seq.current) return
      // 其余的失败（没生成成、条目已在别处处理）由服务端写进视图、卡上自己写原因，接着下一条
      if (!r.ok && r.code === 'llm-unavailable') {
        current.current(undefined)
        setPhase({ kind: 'unavailable' })
        return
      }
    }
    current.current(undefined)
    setPhase({ kind: 'idle' })
  }
  const stop = () => {
    seq.current += 1
    current.current(undefined)
    setPhase({ kind: 'idle' })
  }

  if (phase.kind === 'running') {
    return (
      <div className="pm-suggest-all">
        <ModelBusy label={t('pending.suggestAll.progress', { at: formatNumber(phase.at), total: formatNumber(phase.total) })} onStop={stop} />
      </div>
    )
  }
  if (phase.kind === 'unavailable') return <p className="pm-suggest-all" role="alert">{t('pending.model.unavailable')}</p>
  if (items.length < 2 || model.status === 'unavailable') return null
  return (
    <div className="pm-suggest-all">
      <span>{t('pending.suggestAll.missing', { n: formatNumber(items.length) })}</span>
      <i className="pm-sep" aria-hidden="true">·</i>
      <Button variant="ghost" size="sm" unavailable={session.kind === 'ready' ? undefined : t('session.none.hint')} onClick={() => { void run() }}>
        <Icon name="sparkle" size={14} />{t('pending.suggestAll.run')}
      </Button>
    </div>
  )
}

/**
 * 方案块、建议块的一段：加粗带冒号的小标题（「建议：」「理由：」「依据：」），后面是内容；after 另起一行，缩进到和内容对齐。
 * 小标题和内容同字号。
 */
export function PlanSection({ label, children, after }: {
  label: 'pending.plan.suggestion' | 'pending.plan.why' | 'pending.plan.evidence'
  children: ReactNode
  after?: ReactNode
}) {
  const t = useT()
  return (
    <div className="pm-plan-sec">
      <b className="pm-plan-label">{t(label)}</b>
      <div className="pm-plan-body">{children}</div>
      {after !== undefined && after !== null ? <div className="pm-plan-after">{after}</div> : null}
    </div>
  )
}

/**
 * 方案块、建议块里「理由：」之后的对照或正文框：占整块宽度（不进小标题后面那一格），左右对照按它自己的宽度折成单列。
 */
export function PlanDetail({ children }: { children: ReactNode }) {
  return <div className="pm-plan-detail">{children}</div>
}

/**
 * 有建议：「建议：」加粗的结论，融合、改写时下面一句写进哪条；「理由：」一句理由；之后是稿，「看和原文的对照」原位换成左右对照。
 * 改指令文件里的一句另有样子（rule-edit.tsx）。
 */
function SuggestionView({ suggestion, left, right, consequence }: { suggestion: Suggestion; left: MemoryCard; right: MemoryCard | undefined; consequence: string | undefined }) {
  if (suggestion.action === 'edit-rule' && suggestion.ruleEdit !== undefined) return <RuleEditPlan ruleEdit={suggestion.ruleEdit} reason={suggestion.reason} />
  return <MemorySuggestionView suggestion={suggestion} left={left} right={right} consequence={consequence} />
}

function MemorySuggestionView({ suggestion, left, right, consequence }: { suggestion: Suggestion; left: MemoryCard; right: MemoryCard | undefined; consequence: string | undefined }) {
  const t = useT()
  const [isComparing, setComparing] = useState(false)
  const edit = suggestion.ops.find(op => op.kind === 'edit')
  const keeper = edit === undefined ? undefined : edit.memoryId === right?.id ? right : left
  const draft = edit === undefined ? undefined : { content: edit.content, name: edit.name, summary: edit.summary, tags: edit.tags }
  const hasDraft = keeper !== undefined && draft !== undefined
  return (
    <div className="pm-suggestion pm-plan">
      {/* 带稿的建议先写稿落到哪条，后果和回查说明另起一行 */}
      <PlanSection label="pending.plan.suggestion" after={hasDraft || consequence !== undefined
        ? (
          <>
            {hasDraft
              ? (
                <p className="pm-suggestion-into">
                  {suggestion.action === 'rewrite' ? t('pending.suggestion.rewriteInto')
                    : t('pending.suggestion.mergeInto', keeper === right ? { keep: 'B', drop: 'A' } : { keep: 'A', drop: 'B' })}
                </p>
              )
              : null}
            {consequence !== undefined ? <p className="pm-suggestion-into">{consequence}</p> : null}
          </>
        )
        : undefined}
      >
        <strong className="pm-plan-lead">{t(ACTION_LABEL[suggestion.action])}</strong>
      </PlanSection>
      <PlanSection label="pending.plan.why">{suggestion.reason}</PlanSection>
      {hasDraft
        ? (
          <PlanDetail>
            {isComparing
              ? <DraftCompare memories={[keeper]} base={{ content: keeper.content, name: keeper.name, summary: keeper.summary, tags: keeper.tags }} draft={draft} />
              : <p className="pm-model-text">{draft.content}</p>}
            <Button variant="ghost" size="sm" className="pm-suggestion-compare" aria-expanded={isComparing} onClick={() => { setComparing(v => !v) }}>
              {t(isComparing ? 'pending.suggestion.compareHide' : 'pending.suggestion.compare')}
            </Button>
          </PlanDetail>
        )
        : null}
    </div>
  )
}

export const suggestionCss = `
.pm-suggestion { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 12px); background: var(--pm-accent-tint); }
.pm-suggestion-line { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 1em; row-gap: 2px; margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-suggestion-icon { display: inline-flex; align-self: center; color: var(--pm-accent); }
.pm-suggestion-line .pm-suggestion-icon { margin-right: -0.5em; }
.pm-suggestion-title { font-weight: 600; }
/* 理由之后的稿和对照占整块宽度；容器查询按它自己的宽度把左右对照折成单列（model-edit.tsx 的 .pm-model-compare） */
.pm-plan-detail { display: flex; flex-direction: column; gap: 6px; min-width: 0; container-type: inline-size; }
/* 「看和原文的对照」的字和上面的正文左对齐：抵掉小号按钮的左描边和左内边距，悬停底色仍有留白 */
.pm-plan-detail > .pm-suggestion-compare { align-self: flex-start; margin-left: -10.5px; }
.pm-suggestion-into { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-suggestion-none { display: flex; flex-direction: column; gap: 8px; }
.pm-suggest-all { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-suggest-all .pm-sep { margin: 0; }
.pm-suggest-all .pm-model-busy { flex: 1; font-size: 12px; }
.pm-plan { display: flex; flex-direction: column; gap: 6px; }
.pm-plan-sec { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: 4px; row-gap: 4px; margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-plan-label { font-weight: 600; white-space: nowrap; }
.pm-plan-body { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.pm-plan-lead { font-weight: 600; }
.pm-plan-after { grid-column: 2; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-width: 0; font-size: 12px; color: var(--pm-text-2); }
.pm-plan-after > * { max-width: 100%; }
`
