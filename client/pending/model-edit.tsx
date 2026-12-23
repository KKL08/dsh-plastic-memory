/**
 * 建议整理卡里的「让模型改 / 让模型合并」：写一句要求（可不写）→ 借来的会话的模型生成一稿 → 原文与改后左右对照 → 点「应用」才写入。
 * 生成发 draft-edit（只读，结果只在这个组件的内存里）；应用交回卡片，按手动改、手动合并发 edit-memory / merge-memories，
 * 之后的结果行、撤销都和手动改一样。生成中只锁这张卡。
 * 「停止」只是不再等：命令没法从界面取消，之后到达的结果按请求序号认出来丢掉；目标记忆或它的版本变了也一样。
 * 挂在两段切换的外壳（edit-modes.tsx）里：「放弃」只清掉这一稿、回到写要求（要求保留），关闭面板走外壳。
 * 记忆查看里的修改不是从建议来的，没有建议类型：要求必填，空着时「生成修改」置灰；单条时给快捷意图和说明。
 */
import { diffWords, type Change } from 'diff'
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { scopeOfMemory, type MemoryCard, type MemoryCommand, type ModelEditAdviceType } from '../../src/gui/contract.ts'
import { ErrorLine } from '../command/confirm.tsx'
import { interpret, LLM_FAILURE_KEYS, refuseBeforeSend } from '../command/protocol.ts'
import { failureReason, serverReason, type ReasonText } from '../command/reason.ts'
import { useGateway, type BorrowedSession, type ExecutionResult, type ModelState } from '../gateway.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import { INTENT_BLANK, SINGLE_INTENTS, type Intent } from '../library/intents.ts'
import type { LocaleKey } from '../locales.ts'
import { Button } from '../ui/Button.tsx'
import { keepFocusInPlace, useReturnFocus } from '../ui/focus-return.ts'
import { Icon } from '../ui/Icon.tsx'
import type { EditDraft } from './edit.tsx'
import type { Option } from './unified.tsx'
import { closeOnEscape, useReportEditState, type EditPhase, type EditState } from './edit-modes.tsx'

type DraftCommand = Extract<MemoryCommand, { cmd: 'draft-edit' }>

type Phase =
  | { kind: 'ask'; error?: ReasonText }
  | { kind: 'busy' }
  | { kind: 'result'; draft: EditDraft }

/** 按中文词切分后对照：只用在单条记忆上，合并只并排不高亮。 */
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const diffOf = (before: string, after: string) => diffWords(before, after, { intlSegmenter: segmenter })

/**
 * 让模型改、整理所选这几条命令失败的文案：模型出错带原话，其余按命令协议（拿不到模型、输出不合格式、stale、not-found 等换本地文案）。
 * 单条修改的生成和整理的计划、出稿、应用共用。
 */
export function modelFailureOf(command: MemoryCommand, r: Extract<ExecutionResult, { ok: false }>, t: Translate): ReasonText {
  const outcome = interpret(command, r)
  if (outcome.kind === 'failed' && outcome.isLocalized) return failureReason(outcome, t)
  const reason = serverReason(r.code, r.detail, t)
  // 原话换成了通用说法时，那一句已经说了是模型报错
  if (r.code === 'llm-failed' && reason.title === undefined) return { text: t(LLM_FAILURE_KEYS[r.code], { detail: r.detail ?? '' }) }
  return { ...reason, text: t('command.failed', { detail: reason.text }) }
}

/** 拿到模型名写全句；会话没有模型写原因；还在问或没给名字只写后半句。 */
function hintOf(model: ModelState, t: Translate): string {
  if (model.status === 'unavailable') return t('pending.model.unavailable')
  return model.status === 'ready' && model.model !== undefined ? t('pending.model.hint', { model: model.model }) : t('pending.model.hintNoName')
}

/**
 * 写要求区底栏：左侧的提示和「生成」的置灰原因。拿不到模型最先；other 是调用方另有的原因，排在它之后、要求空着之前。
 * 要求空着（isMissing）时提示写要求（empty 是调用方换的说法），否则写用哪个模型。
 */
export function requestFootOf(model: ModelState, isMissing: boolean, t: Translate, other?: string, empty: LocaleKey = 'library.model.empty'): { hint: string; blocked: string | undefined } {
  const isUnavailable = model.status === 'unavailable'
  return {
    hint: isMissing && !isUnavailable ? t(empty) : hintOf(model, t),
    blocked: isUnavailable ? t('pending.model.unavailable') : other ?? (isMissing ? t(empty) : undefined),
  }
}

/** 模型生成中的一行：跳动的点、在做什么、「停止」。 */
export function ModelBusy({ label, onStop }: { label: string; onStop: () => void }) {
  const t = useT()
  return (
    <div className="pm-model-busy" role="status">
      <span className="pm-model-dot" aria-hidden="true" />
      <span>{label}</span>
      <Button variant="ghost" onClick={onStop}>{t('pending.model.stop')}</Button>
    </div>
  )
}

export function ModelEditPanel({ memories, adviceType, typeTitle, base, keeper, session, unavailable, onClose, onApply, onStateChange, isAuto = false, other, dreamDraft, beforeLabel }: {
  /** 一条，或合并时两条（卡片上的左右顺序）。 */
  memories: readonly [MemoryCard] | readonly [MemoryCard, MemoryCard]
  /** 从建议整理卡来时的建议类型（要求可不写，按它的默认要求）；记忆查看里没有，要求必填。 */
  adviceType?: ModelEditAdviceType
  /** 建议类型的标题，写进输入框的说明。 */
  typeTitle?: string
  /** 模型没改名称、标签时沿用的值，也是对照里原来的名称、摘要、标签：单条是它自己，合并是手动合并的预填。 */
  base: EditDraft
  /** 合并时保留哪条（mergeKeeperIndex）。 */
  keeper?: 0 | 1
  session: BorrowedSession
  /** 卡片的忙状态（应用中、等确认）。 */
  unavailable: string | undefined
  /** 写要求时的「取消」：关闭整个面板。 */
  onClose: () => void
  onApply: (draft: EditDraft) => void
  onStateChange?: (state: EditState) => void
  /** 「按建议处理」打开的：一打开就按建议类型的默认要求生成，不先停在写要求。 */
  isAuto?: boolean
  /**
   * 待处理卡「其他处理」打开的：写要求这一步换成「其他处理」面板（OtherPanel），带这张卡的提问、直接处理和常用要求，
   * 要求必填（不带建议类型的默认要求，免得和按建议处理是同一件事）。
   */
  other?: { ask: string; options: readonly Option[]; requests: readonly Intent[]; confirm?: ReactNode }
  /**
   * 改记忆梦境的一份稿：生成时发 dreamDraft、不带 memories（稿还不是记忆，或改的是稿不是目标现在的正文）。
   * 这时 memories 是稿画成的卡，只用来对照和认出目标变了。
   */
  dreamDraft?: NonNullable<DraftCommand['dreamDraft']>
  /** 对照左栏的标题，缺省「原文」。 */
  beforeLabel?: string
}) {
  const t = useT()
  const id = useId()
  const gateway = useGateway()
  // 面板打开时才问借来的会话用哪个模型（每个会话只问一次）：问一次会在那个会话的日志里留一条记录
  const model = gateway.useModel(session)
  const [phase, setPhase] = useState<Phase>({ kind: 'ask' })
  const [request, setRequest] = useState('')
  /** 「再改改」的起点。 */
  const [previous, setPrevious] = useState<EditDraft | undefined>(undefined)
  /** 此前每一轮写过的要求，按先后：「再改改」时带上，前几轮纠正过的事实不丢。 */
  const [priorRequests, setPriorRequests] = useState<string[]>([])
  /** 正在等的那次请求的序号：停止、收起后序号前进，旧请求的结果对不上号就丢掉。 */
  const seq = useRef(0)
  useEffect(() => () => { seq.current += 1 }, [])
  // 目标记忆或它的版本变了：在等的那次作废，回到写要求
  const target = memories.map(m => `${m.id}@${m.updatedAt}@${m.digest ?? ''}`).join('|')
  const lastTarget = useRef(target)
  useEffect(() => {
    if (lastTarget.current === target) return
    lastTarget.current = target
    seq.current += 1
    setPhase(prev => (prev.kind === 'busy' ? { kind: 'ask' } : prev))
  }, [target])
  /** 点过「应用」：之后卡片忙着（保存中、等确认）就报 saving。 */
  const [hasApplied, setApplied] = useState(false)
  // 卡片不忙了（命令回来了：失败、确认被取消，或发送前就拦下）就复位，之后卡片因别的原因不可用不算保存中
  useEffect(() => { if (hasApplied && unavailable === undefined) setApplied(false) }, [hasApplied, unavailable])
  const reported: EditPhase = phase.kind === 'ask' ? 'idle' : phase.kind === 'busy' ? 'busy' : hasApplied && unavailable !== undefined ? 'saving' : 'result'
  // 「再改改」后还没写新要求时，上一稿也是没应用的稿
  useReportEditState(onStateChange, reported, request.trim() !== '' || phase.kind === 'result' || previous !== undefined)
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)

  const isRequired = adviceType === undefined
  const isSingle = memories.length === 1
  // 按建议处理：打开就生成一次（只在挂上后第一次知道模型可用时）
  const autoOnce = useRef(isAuto)
  const generate = () => {
    if (session.kind !== 'ready') return
    const text = request.trim()
    if (isRequired && text === '') return
    const command: DraftCommand = {
      cmd: 'draft-edit',
      ...(adviceType !== undefined ? { adviceType } : {}),
      ...(dreamDraft !== undefined ? { dreamDraft } : { memories: memories.map(m => ({ memoryId: m.id, layer: scopeOfMemory(m) })) as NonNullable<DraftCommand['memories']> }),
      ...(text !== '' ? { request: text } : {}),
      ...(priorRequests.length > 0 ? { priorRequests } : {}),
      ...(previous !== undefined ? { previous } : {}),
    }
    // 命令文本会进借用会话的日志：要求、此前的要求、上一稿里有高危密钥就不发
    const refused = refuseBeforeSend(command)
    if (refused !== undefined) { setPhase({ kind: 'ask', error: failureReason(refused, t) }); return }
    const mine = ++seq.current
    keepFocusInPlace()
    setPhase({ kind: 'busy' })
    void gateway.execute(session.sessionId, command).then((r) => {
      if (mine !== seq.current) return
      if (!r.ok) { setPhase({ kind: 'ask', error: modelFailureOf(command, r, t) }); return }
      if (r.draft === undefined) { setPhase({ kind: 'ask', error: { text: t('pending.model.invalid') } }); return }
      const { content, summary, name, tags } = r.draft
      setPhase({ kind: 'result', draft: { content, summary, name: name ?? base.name, tags: tags ?? base.tags } })
    })
  }
  const stop = () => {
    seq.current += 1
    setPhase({ kind: 'ask' })
  }
  // 等知道模型可不可用再生成：拿不到模型时停在写要求那一步，写明原因，不发请求
  useEffect(() => {
    if (!autoOnce.current || session.kind !== 'ready' || model.status === 'unknown') return
    autoOnce.current = false
    if (model.status === 'ready') generate()
  }, [session.kind, model.status])

  // 「其他处理」的展开区自己接 Esc（编辑面板的 Esc 归外壳）：命令在途或等确认时不收起，生成中照样收起
  const onKeyDown = closeOnEscape(onClose, unavailable !== undefined)
  if (phase.kind === 'busy') {
    return (
      <div ref={root} className="pm-edit" onKeyDown={onKeyDown}>
        <ModelBusy label={t('pending.model.busy')} onStop={stop} />
      </div>
    )
  }

  if (phase.kind === 'ask') {
    if (other !== undefined) {
      return (
        <div ref={root} className="pm-edit" onKeyDown={onKeyDown}>
          <OtherPanel
            id={id}
            ask={other.ask}
            options={other.options}
            confirm={other.confirm}
            unavailable={unavailable}
            handOff={{ kind: 'edit', requests: other.requests, value: request, onChange: setRequest, model, error: phase.error, onSubmit: generate }}
            onClose={onClose}
          />
        </div>
      )
    }
    const foot = requestFootOf(model, isRequired && request.trim() === '', t)
    return (
      <div ref={root} className="pm-edit" onKeyDown={onKeyDown}>
        <RequestBox
          id={id}
          label={isRequired ? t('library.model.ask') : t('pending.model.ask', { type: typeTitle ?? '' })}
          value={request}
          onChange={setRequest}
          intents={isSingle ? SINGLE_INTENTS : undefined}
          placeholder={isSingle ? t('library.model.placeholder') : undefined}
        />
        {phase.error !== undefined ? <ErrorLine error={phase.error} /> : null}
        <div className="pm-edit-foot">
          <span className="pm-edit-hint">{foot.hint}</span>
          <div className="pm-edit-actions">
            <Button variant="ghost" unavailable={unavailable} onClick={onClose}>{t('pending.cancel')}</Button>
            <Button variant="primary" unavailable={unavailable ?? foot.blocked} onClick={generate}>{t('pending.model.generate')}</Button>
          </div>
        </div>
      </div>
    )
  }

  const { draft } = phase
  return (
    <div ref={root} className="pm-edit pm-model-result" onKeyDown={onKeyDown}>
      <DraftCompare memories={memories} base={base} draft={draft} keeper={keeper} beforeLabel={beforeLabel} />
      <div className="pm-edit-foot">
        <span className="pm-edit-hint" />
        <div className="pm-edit-actions">
          <Button variant="ghost" unavailable={unavailable} onClick={() => { setPhase({ kind: 'ask' }) }}>{t('pending.model.discard')}</Button>
          <Button
            unavailable={unavailable}
            onClick={() => {
              const text = request.trim()
              if (text !== '') setPriorRequests(prior => [...prior, text])
              setPrevious(draft); setRequest(''); setPhase({ kind: 'ask' })
            }}
          >
            {t('pending.model.again')}
          </Button>
          <Button variant="primary" unavailable={unavailable} onClick={() => { setApplied(true); onApply(draft) }}>{t('pending.model.apply')}</Button>
        </div>
      </div>
    </div>
  )
}

/**
 * 原文与改后左右对照：单条按词高亮（原文一侧标删掉的、改后一侧标新增的），合并只并排；下方「N → M 字」，合并时加上哪条进最近删除。
 * 名称、摘要、标签变了才列出来。单条、合并的模型面板和整理所选的对照应用共用。
 */
export function DraftCompare({ memories, base, draft, keeper, beforeLabel }: {
  memories: readonly [MemoryCard] | readonly [MemoryCard, MemoryCard]
  /** 对照里原来的名称、摘要、标签。 */
  base: EditDraft
  draft: EditDraft
  keeper?: 0 | 1 | undefined
  /** 左栏的标题，缺省「原文」（合并时「两条原文」）。 */
  beforeLabel?: string | undefined
}) {
  const t = useT()
  const id = useId()
  const isMerge = memories.length === 2
  const chars = memories.reduce((n, m) => n + m.content.length, 0)
  // 名称、摘要、标签：变了才列出来
  const fields = [
    { label: t('pending.edit.summary'), before: base.summary, after: draft.summary },
    { label: t('pending.edit.name'), before: base.name, after: draft.name },
    { label: t('pending.edit.tags'), before: base.tags.join('、'), after: draft.tags.join('、') },
  ].filter(f => f.before !== f.after).map(f => ({ ...f, parts: isMerge ? undefined : diffOf(f.before, f.after) }))
  const side = (index: 0 | 1) => t(index === 0 ? 'pending.model.left' : 'pending.model.right')
  const removed = keeper === undefined ? undefined : side(keeper === 0 ? 1 : 0)
  const contentParts = isMerge ? undefined : diffOf(memories[0].content, draft.content)
  const before = contentParts === undefined
    ? memories.map(m => <p key={m.id} className="pm-model-text">{m.content}</p>)
    : <p className="pm-model-text"><Diff parts={contentParts} side="before" /></p>
  const after = <p className="pm-model-text">{contentParts === undefined ? draft.content : <Diff parts={contentParts} side="after" />}</p>
  const fieldRows = (which: 'before' | 'after') => fields.map(f => (
    <p key={f.label} className="pm-model-field">
      <span className="pm-model-field-label">{f.label}</span>
      {f.parts === undefined ? f[which] : <Diff parts={f.parts} side={which} />}
    </p>
  ))
  return (
    <>
      <div className="pm-model-compare">
        <section className="pm-model-pane" aria-labelledby={`${id}-before`}>
          <h4 id={`${id}-before`} className="pm-model-pane-title">{beforeLabel ?? t(isMerge ? 'pending.model.mergeBefore' : 'pending.model.before')}</h4>
          <div className="pm-model-body">{before}{fieldRows('before')}</div>
        </section>
        <section className="pm-model-pane" aria-labelledby={`${id}-after`}>
          <h4 id={`${id}-after`} className="pm-model-pane-title">
            {keeper !== undefined ? t('pending.model.mergeAfter', { side: side(keeper) }) : t('pending.model.after')}
          </h4>
          <div className="pm-model-body">{after}{fieldRows('after')}</div>
        </section>
      </div>
      <p className="pm-model-stat">
        <span>{t('pending.edit.count', { from: formatNumber(chars), to: formatNumber(draft.content.length) })}</span>
        {removed !== undefined ? <><span aria-hidden="true">{' · '}</span><span>{t('pending.model.mergeNote', { side: removed })}</span></> : null}
      </p>
    </>
  )
}

/**
 * 写要求区：标签（给了才有）、快捷意图（给了才有，在要求框上面）、要求框。点带模板的意图把模板换进要求框（替换原有内容）、
 * 选中第一个「___」等用户改；带模板的意图是带加号的浅底小标签，读屏另读一句「点了把这句填进要求框」。它们不是开关，
 * 不带按下状态；最近填过的那一项只在样式上标出（pm-intent--picked）。记忆查看的单条修改、整理所选、整理后再改，
 * 待处理卡的按建议处理、「其他处理」面板（OtherPanel）共用。
 * 没有模板的意图不填要求框，点了交给 onPick（整理所选的「这两条互相矛盾」）。
 * 给了 selection 时没有模板的项是真开关，按 pressed 显示按下，这时带模板的项都不标；点带模板的项先告诉调用方再填模板。
 */
export function RequestBox({ id, label, value, onChange, intents, intentsLabel, onPick, placeholder, unavailable, selection, autoFocus = true }: {
  /** 要求框的 id 前缀（同一面板里的 useId）：要求框是 `${id}-ask`。 */
  id: string
  /** 提问；不给时由外面的面板写提问、指向要求框（OtherPanel）。 */
  label?: string | undefined
  value: string
  onChange: (value: string) => void
  intents?: readonly Intent[] | undefined
  /** 快捷意图那一组的标签，缺省「常用要求」的说法。 */
  intentsLabel?: string | undefined
  onPick?: ((id: string) => void) | undefined
  placeholder?: string | undefined
  /** 快捷意图暂不可用的原因（卡上命令在途、等确认时）：按钮标不可用、点击被吞掉。 */
  unavailable?: string | undefined
  /** 由调用方控制的按下状态（整理工作区的「这两条互相矛盾」）；缺省时行为照旧。 */
  selection?: { pressed: string | undefined; onTemplate: (id: string) => void } | undefined
  /** 打开时焦点进要求框；「其他处理」面板上面还有直接处理时由面板把焦点放在提问上。 */
  autoFocus?: boolean
}) {
  const t = useT()
  const box = useRef<HTMLTextAreaElement>(null)
  const [picked, setPicked] = useState<string>()
  /** 每填一次模板加一：填进去之后（渲染完）选中第一个空。 */
  const [filled, setFilled] = useState(0)
  useLayoutEffect(() => {
    const el = box.current
    if (filled === 0 || el === null) return
    el.focus()
    const at = el.value.indexOf(INTENT_BLANK)
    if (at >= 0) el.setSelectionRange(at, at + INTENT_BLANK.length)
  }, [filled])
  return (
    <>
      {label !== undefined ? <label className="pm-request-label" htmlFor={`${id}-ask`}>{label}</label> : null}
      {intents !== undefined && intents.length > 0
        ? (
          <div className="pm-intents" role="group" aria-labelledby={`${id}-intents`}>
            <span id={`${id}-intents`} className="pm-intents-label">{intentsLabel ?? t('library.model.intents')}</span>
            <span className="pm-intents-list">
              {intents.map(intent => (
                <Button
                  key={intent.id}
                  variant="quiet"
                  className={intent.template === undefined ? 'pm-intent'
                    : selection?.pressed === undefined && picked === intent.id && value !== '' ? 'pm-intent pm-request-chip pm-intent--picked' : 'pm-intent pm-request-chip'}
                  unavailable={unavailable}
                  aria-pressed={intent.template === undefined && selection !== undefined ? selection.pressed === intent.id : undefined}
                  aria-describedby={intent.template === undefined || unavailable !== undefined ? undefined : `${id}-fill`}
                  onClick={() => {
                    const { template } = intent
                    if (template === undefined) { onPick?.(intent.id); return }
                    selection?.onTemplate(intent.id)
                    onChange(t(template)); setPicked(intent.id); setFilled(n => n + 1)
                  }}
                >
                  {intent.template !== undefined ? <Icon name="plus" size={12} /> : null}
                  {intent.text !== undefined ? intent.text : t(intent.label)}
                </Button>
              ))}
            </span>
            {intents.some(intent => intent.template !== undefined) ? <span id={`${id}-fill`} className="pm-sr-only">{t('pending.unified.req.fillHint')}</span> : null}
          </div>
        )
        : null}
      <textarea
        ref={box}
        id={`${id}-ask`}
        className="pm-edit-input pm-model-ask"
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(event) => { onChange(event.target.value) }}
      />
    </>
  )
}

/**
 * 「交给模型处理」那一块交给模型后的去向：冲突类出方案（draft-proposal），单条出改写稿（draft-edit），
 * 几条出整理计划（plan-edits，count 是实际交给模型的条数）。
 */
export type HandOff = { kind: 'proposal' } | { kind: 'edit' } | { kind: 'plan'; count: number }

function handOffNoteOf(to: HandOff, t: Translate): string {
  if (to.kind !== 'plan') return t(to.kind === 'proposal' ? 'pending.unified.model.proposal' : 'pending.unified.model.edit')
  return to.count === 2 ? t('pending.unified.model.plan.two') : t('pending.unified.model.plan', { n: to.count })
}

/** 「直接处理」那一块的说明，按选项上的性质：全是自己动手改时说自己改原文；否则说点了就生效，有要第二步的再说会先问你。 */
export function directNoteOf(options: readonly Option[], t: Translate): string {
  if (options.every(o => o.nature === 'manual')) return t('pending.unified.direct.manual')
  return t(options.some(o => o.nature === 'confirm') ? 'pending.unified.direct.nowConfirm' : 'pending.unified.direct.now')
}

/**
 * 「其他处理」面板的外壳：待处理卡的四条入口（冲突类的 ProposalRequest、单条的 ModelEditPanel、几条的 BatchRequestPanel、
 * 不能交给模型时的 OptionsPanel）都经它排，卡种只给内容。从上到下：提问；不能交给模型时一句原因；「直接处理」（卡给了直接选项才有）；
 * 两块都有时一条细线；「交给模型处理」（给了 handOff 才有：说明按去向写，常用要求在要求框上面）；底栏「取消」和「交给模型整理」。
 * 外层的容器（焦点、Esc、隐藏）由调用方给。
 */
export function OtherPanel({ id, ask, options, confirm, unavailable, blocked, handOff, onClose }: {
  /** 同一面板里的 useId：要求框、两块的标题按它取 id。 */
  id: string
  ask: string
  options: readonly Option[]
  /** 点了要确认的直接选项后卡片给的原位确认：换掉直接处理那一排按钮，面板其余部分照旧；取消后那一排回来。 */
  confirm?: ReactNode
  /** 卡上暂不可用的原因（命令在途、等确认）：直接处理、常用要求、取消、交给模型整理都标不可用。 */
  unavailable: string | undefined
  /** 不能交给模型的原因：写在提问下面，这时没有「交给模型处理」。 */
  blocked?: string | undefined
  handOff?: (HandOff & {
    /** 常用要求（带模板，点了只填要求框）；空着就不出那一行。 */
    requests: readonly Intent[]
    value: string
    onChange: (value: string) => void
    /** 借来的会话的模型状态：底栏提示和「交给模型整理」的置灰原因按它。 */
    model: ModelState
    /** 这次没生成成的原因。 */
    error?: ReasonText | undefined
    onSubmit: () => void
  }) | undefined
  onClose: () => void
}) {
  const t = useT()
  const hasDirect = options.length > 0
  // 两块都有时焦点先落在提问上，Tab 依次经过直接处理、常用要求、要求框；只有一块时照旧落在那一块的第一个控件
  const isAskFocused = hasDirect && handOff !== undefined
  const ask$ = useRef<HTMLLabelElement>(null)
  useEffect(() => { if (isAskFocused) ask$.current?.focus() }, [isAskFocused])
  // 打开面板时焦点进第一个直接选项；确认行收起、那一排重新挂上时不抢，焦点由确认行还给刚才点的那一项
  const isOpening = useRef(true)
  useEffect(() => { isOpening.current = false }, [])
  const foot = handOff === undefined ? undefined : requestFootOf(handOff.model, handOff.value.trim() === '', t, undefined, 'pending.unified.emptyRequest')
  // 底栏只说用哪个模型（拿不到模型时写原因）；去向写在小节说明里，要求空着按钮置灰就够
  const hint = handOff === undefined ? ''
    : handOff.model.status === 'unavailable' ? t('pending.model.unavailable')
      : handOff.model.status === 'ready' && handOff.model.model !== undefined ? t('pending.proposal.hint', { model: handOff.model.model }) : ''
  const head = (key: 'direct' | 'model', title: string, note: string) => (
    <div className="pm-other-head">
      <p id={`${id}-${key}`} className="pm-other-title">{title}</p>
      <p id={`${id}-${key}-note`} className="pm-other-note">{note}</p>
    </div>
  )
  return (
    <>
      {handOff !== undefined
        // 两块都出时小节标题已经说清，提问只给读屏，焦点照旧先落在它上面
        ? <label ref={ask$} className={isAskFocused ? 'pm-request-label pm-sr-only' : 'pm-request-label'} htmlFor={`${id}-ask`} tabIndex={isAskFocused ? -1 : undefined}>{ask}</label>
        : <p className="pm-request-label">{ask}</p>}
      {blocked !== undefined ? <p className="pm-other-reason">{blocked}</p> : null}
      {hasDirect
        ? (
          <div className="pm-other-block" role="group" aria-labelledby={`${id}-direct`} aria-describedby={`${id}-direct-note`}>
            {head('direct', t('pending.unified.direct'), directNoteOf(options, t))}
            <div className="pm-other-options">
              {confirm ?? options.map(o => (
                <Button key={o.id} className="pm-direct-option" unavailable={unavailable} autoFocus={isOpening.current && handOff === undefined && o === options[0]} onClick={o.onPick}>{o.text}</Button>
              ))}
            </div>
          </div>
        )
        : null}
      {hasDirect && handOff !== undefined ? <hr className="pm-other-divider" /> : null}
      {handOff !== undefined
        ? (
          <div className="pm-other-block" role="group" aria-labelledby={`${id}-model`} aria-describedby={`${id}-model-note`}>
            {head('model', t('pending.unified.model'), handOffNoteOf(handOff, t))}
            <RequestBox
              id={id}
              value={handOff.value}
              onChange={handOff.onChange}
              intents={handOff.requests}
              intentsLabel={t('pending.unified.commonRequests')}
              unavailable={unavailable}
              placeholder={t('pending.unified.writeRequest')}
              autoFocus={!hasDirect}
            />
            {handOff.error !== undefined ? <ErrorLine error={handOff.error} /> : null}
          </div>
        )
        : null}
      <div className="pm-edit-foot">
        <span className="pm-edit-hint">{hint}</span>
        <div className="pm-edit-actions">
          <Button variant="ghost" unavailable={unavailable} onClick={onClose}>{t('pending.cancel')}</Button>
          {handOff !== undefined && foot !== undefined
            ? <Button variant="primary" unavailable={unavailable ?? foot.blocked} onClick={handOff.onSubmit}>{t('pending.unified.handOff')}</Button>
            : null}
        </div>
      </div>
    </>
  )
}

/** 一行文字的左右对照（改指令文件里的一句）：两侧各带标题，原文一侧标删掉的、改后一侧标新增的。 */
export function LineCompare({ before, after, beforeLabel, afterLabel }: { before: string; after: string; beforeLabel: string; afterLabel: string }) {
  const id = useId()
  const parts = diffOf(before, after)
  return (
    <div className="pm-model-compare">
      <section className="pm-model-pane" aria-labelledby={`${id}-before`}>
        <h4 id={`${id}-before`} className="pm-model-pane-title">{beforeLabel}</h4>
        <div className="pm-model-body"><p className="pm-model-text"><Diff parts={parts} side="before" /></p></div>
      </section>
      <section className="pm-model-pane" aria-labelledby={`${id}-after`}>
        <h4 id={`${id}-after`} className="pm-model-pane-title">{afterLabel}</h4>
        <div className="pm-model-body"><p className="pm-model-text"><Diff parts={parts} side="after" /></p></div>
      </section>
    </div>
  )
}

/** 对照的一侧：原文一侧只标删掉的，改后一侧只标新增的。 */
function Diff({ parts, side }: { parts: Change[]; side: 'before' | 'after' }) {
  return (
    <>
      {parts.map((part, i) => part.added ? (side === 'after' ? <ins key={i}>{part.value}</ins> : null)
        : part.removed ? (side === 'before' ? <del key={i}>{part.value}</del> : null)
          : <Fragment key={i}>{part.value}</Fragment>)}
    </>
  )
}

export const modelEditCss = `
.pm-model-ask { min-height: 58px; resize: vertical; }
/* 写要求区的提问行：比框下的说明、小标签高一档 */
.pm-request-label { font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-model-ask::placeholder { color: var(--pm-text-2); }
/* 标签一列、选项一列：窄屏换行时后面几行和第一个选项左对齐，不折到标签下面 */
.pm-intents { display: flex; align-items: baseline; gap: 6px; }
.pm-intents-label { flex-shrink: 0; margin-right: 2px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-intents-list { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.pm-intent[aria-pressed='true'], .pm-intent.pm-intent--picked { background: var(--pm-pressed); color: var(--pm-text); }
/* 常用要求：浅底圆角、带加号的小标签，和直接处理的描边按钮一眼分开。折成两行时上下留白；圆角取固定值，
   不随高度变成半圆切到首尾的字；加号不被挤扁 */
.pm-btn.pm-request-chip { gap: 2px; padding: 3px 10px 3px 6px; border-radius: 12px; }
.pm-request-chip svg { flex-shrink: 0; }
/* 带记忆名、项目名的选项（改留「…」作当前、删除「…」）：名字长时在按钮里折行，不撑出卡片 */
.pm-btn.pm-intent { white-space: normal; height: auto; min-height: 24px; max-width: 100%; flex-shrink: 1; text-align: start; overflow-wrap: anywhere; }
/* 「其他处理」面板的两块：小节标题（同提问一档 600；Windows 的雅黑、Segoe UI 没有 500）、一句说明、内容；两块之间一条细线 */
.pm-other-block { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.pm-other-head { display: flex; flex-direction: column; gap: 8px; }
.pm-other-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-other-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-other-reason { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); }
.pm-other-options { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
/* 带记忆名、项目名的选项（改留「…」作当前、删除「…」）：名字长时在按钮里折行，不撑出卡片 */
.pm-btn.pm-direct-option { white-space: normal; max-width: 100%; flex-shrink: 1; text-align: start; overflow-wrap: anywhere; }
/* 换掉那一排的原位确认：靠左，窄时确认句换行、两个链接成组跟在后面；句子和链接之间比链接之间多留一点 */
.pm-other-options .pm-soft-confirm { flex: 0 1 auto; flex-wrap: wrap; min-width: 0; column-gap: 12px; row-gap: 2px; white-space: normal; }
.pm-other-options .pm-soft-confirm-links { flex: none; white-space: nowrap; }
/* 彻底删除的确认块已在面板的浅底里：不再加内边距，按钮靠左 */
.pm-other-options .pm-pending-confirm { flex: 1 1 100%; padding: 0; }
.pm-other-options .pm-pending-actions { justify-content: flex-start; }
.pm-other-divider { margin: 8px 0; border: 0; border-top: .5px solid var(--pm-line); }
.pm-model-note { display: flex; align-items: flex-start; gap: 6px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-model-note svg { flex-shrink: 0; margin-top: 2px; }
.pm-model-busy { display: flex; align-items: center; gap: 10px; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); }
.pm-model-busy .pm-btn { margin-left: auto; }
.pm-model-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--pm-text-2); animation: pm-model-pulse 1.2s ease-in-out infinite; }
@keyframes pm-model-pulse { 0%, 100% { opacity: .3; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .pm-model-dot { animation: none; } }
.pm-model-result { container-type: inline-size; }
.pm-model-compare { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@container (max-width: 520px) { .pm-model-compare { grid-template-columns: minmax(0, 1fr); } }
.pm-model-pane { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.pm-model-pane-title { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-model-body {
  display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px);
  background: var(--pm-bg); border: .5px solid var(--pm-line-card);
}
.pm-model-text, .pm-model-field { margin: 0; font-size: 13px; line-height: 1.6; color: var(--pm-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-model-field { font-size: 12px; }
.pm-model-field-label { margin-right: 8px; color: var(--pm-text-2); }
.pm-model-body del { color: var(--pm-text-2); text-decoration-color: var(--pm-text-2); background: var(--pm-hover); }
.pm-model-body ins { text-decoration: none; background: var(--pm-hover); box-shadow: inset 0 -1px 0 var(--pm-text); }
.pm-model-stat { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); font-variant-numeric: tabular-nums; }
`
