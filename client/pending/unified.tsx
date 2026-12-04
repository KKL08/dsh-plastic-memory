/**
 * 待处理卡统一排法的共用件：正文是一张或左右两张描边卡（两张时带 A、B，栏头是字母和推荐标签），信息行末尾是「打开文件」的纯图标按钮；
 * 下面是主题色浅底的建议块（「建议：」做什么、会怎样，「理由：」为什么）；卡底一行靠右只有两个按钮：主按钮「按建议处理」、次按钮「其他处理」。
 * 「其他处理」展开的输入区：提问、「直接处理」一排（点了当场执行，不经过模型）、要求框（交给模型出方案）。
 * 不能交给模型时（card-edit.ts canHandToModel）没有要求框，只有「直接处理」一排和一句原因（OptionsPanel）。
 */
import { createContext, useContext, useId, useRef, useState, type ReactNode } from 'react'
import { RETENTION_MS, retentionDays, type BaselineLine, type MemoryCard as MemoryCardData } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT, type Translate } from '../i18n.tsx'
import type { Intent } from '../library/intents.ts'
import type { LocaleKey } from '../locales.ts'
import { Button } from '../ui/Button.tsx'
import { BaselineSide, RulingSide } from '../ui/ConflictRuling.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { closeOnEscape } from './edit-modes.tsx'
import { RequestBox } from './model-edit.tsx'
import { PlanSection } from './suggestion.tsx'

/** 信息行末尾的「打开文件」：14px 图标，读屏名称带上文件或记忆的名称。打开失败交给卡片写在底部。 */
export function OpenFileButton({ name, path, onFail }: { name: string; path: string; onFail?: (() => void) | undefined }) {
  const t = useT()
  const gateway = useGateway()
  const label = t('pending.unified.openFile', { name })
  return (
    <Button variant="icon" className="pm-open-file" aria-label={label} title={label} onClick={() => { void gateway.openPath(path, 'open').then((ok) => { if (!ok) onFail?.() }) }}>
      <Icon name="openFile" size={14} />
    </Button>
  )
}

/** 一条记忆的「打开文件」。 */
export const openMemory = (memory: MemoryCardData, onFail?: () => void) => <OpenFileButton name={memory.name} path={memory.filePath} onFail={onFail} />

/** 指令文件那一栏的「打开文件」：视图给了文件路径才有。 */
export const openBaseline = (line: BaselineLine, onFail?: () => void) =>
  (line.path === undefined ? undefined : <OpenFileButton name={line.file} path={line.path} onFail={onFail} />)

interface BoxMemoryProps {
  now: number
  typeLabel: (type: string) => string
  projectName?: (memory: MemoryCardData) => string | undefined
  /** 栏头的推荐标签（「建议留作当前」「建议提升这条」）。 */
  badgeOf?: (memory: MemoryCardData) => ReactNode
  /** 打开文件失败。 */
  onOpenFail?: () => void
}

function BoxMemory({ memory, now, typeLabel, projectName, onOpenFail }: BoxMemoryProps & { memory: MemoryCardData }) {
  return <MemoryCard memory={memory} now={now} typeLabel={typeLabel(memory.type)} projectName={projectName?.(memory)} scrollable metaEnd={openMemory(memory, onOpenFail)} />
}

/** 一条记忆：一张描边卡；有推荐标签时带栏头。 */
export function SingleBox(props: BoxMemoryProps & { memory: MemoryCardData }) {
  return <RulingSide label={props.memory.name} badge={props.badgeOf?.(props.memory)}><BoxMemory {...props} /></RulingSide>
}

/**
 * 两条对照：左右两栏，各一张描边卡、栏头带 A / B 和推荐标签，等高、正文顶部对齐，栏里不放按钮。读不到的一方写一句说明。
 * baseline 给了时 B 栏是指令文件那一句（和指令文件重复的一条）。
 */
export function PairBox({ left, right, missing, baseline, onBaselineOpenFail, ...rest }: BoxMemoryProps & {
  left: MemoryCardData | null
  right?: MemoryCardData | null
  /** 读不到的一方写什么。 */
  missing: string
  baseline?: BaselineLine | undefined
  onBaselineOpenFail?: () => void
}) {
  const t = useT()
  const side = (letter: 'A' | 'B', memory: MemoryCardData | null) => (
    <RulingSide letter={letter} label={t('conflict.side', { side: letter })} badge={memory === null ? undefined : rest.badgeOf?.(memory)}>
      {memory === null ? <p className="pm-conflict-missing">{missing}</p> : <BoxMemory {...rest} memory={memory} />}
    </RulingSide>
  )
  return (
    <div className="pm-unified-pair">
      {side('A', left)}
      {baseline !== undefined ? <BaselineSide line={baseline} end={openBaseline(baseline, onBaselineOpenFail)} /> : side('B', right ?? null)}
    </div>
  )
}

/** 建议块：主题色浅底，「建议：」写按建议处理会做什么、后果，「理由：」写为什么；after 跟在建议下面（稿、去向）。 */
export function PlanBlock({ suggestion, reason, after }: { suggestion: ReactNode; reason?: ReactNode; after?: ReactNode }) {
  return (
    <div className="pm-suggestion pm-plan">
      <PlanSection label="pending.plan.suggestion" after={after}>{suggestion}</PlanSection>
      {reason !== undefined ? <PlanSection label="pending.plan.why">{reason}</PlanSection> : null}
    </div>
  )
}

/**
 * 卡底一行靠右：主按钮（缺省「按建议处理」，没有建议时由卡片换成「给出建议」或不给）在前，次按钮「其他处理」在后。
 */
export function ActionRow({ primary, onOther, unavailable }: {
  primary?: { label?: ReactNode; onClick: () => void; unavailable?: string | undefined } | undefined
  onOther: (() => void) | undefined
  unavailable: string | undefined
}) {
  const t = useT()
  return (
    <div className="pm-unified-actions">
      {primary !== undefined
        ? <Button variant="primary" unavailable={primary.unavailable ?? unavailable} onClick={primary.onClick}>{primary.label ?? t('pending.unified.apply')}</Button>
        : null}
      {onOther !== undefined ? <Button unavailable={unavailable} onClick={onOther}>{t('pending.unified.other')}</Button> : null}
    </div>
  )
}

/** 「直接处理」的一项：点了交给卡片（删除类的原位确认由卡片管）。 */
export interface Option { id: string; text: string; onPick: () => void }

export const optionIntents = (options: readonly Option[]): Intent[] => options.map(o => ({ id: o.id, text: o.text }))
export const pickOption = (options: readonly Option[]) => (id: string) => { options.find(o => o.id === id)?.onPick() }

/** 输入区的提问：按卡上有几条记忆。 */
export function askOf(count: number, t: Translate): string {
  return t(count === 1 ? 'pending.unified.ask.one' : count === 2 ? 'pending.unified.ask.pair' : 'pending.unified.ask.many')
}

/** 要求框的占位：新的说法后面跟这张卡的例子（没有例子的卡只写前半句）。 */
export function placeholderOf(example: LocaleKey | undefined, t: Translate): string {
  return example === undefined ? t('pending.unified.placeholderBare') : t('pending.unified.placeholder', { example: t(example) })
}

/**
 * 不能交给模型时的输入区：提问、一句原因、「直接处理」一排，底栏「取消」。
 */
export function OptionsPanel({ label, options, note, unavailable, onClose }: {
  label: string
  options: readonly Option[]
  /** 为什么不能交给模型。 */
  note?: string | undefined
  unavailable: string | undefined
  onClose: () => void
}) {
  const t = useT()
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  return (
    <div ref={root} className="pm-edit pm-proposal" onKeyDown={closeOnEscape(onClose)}>
      <p className="pm-request-label">{label}</p>
      {note !== undefined ? <p className="pm-model-note"><Icon name="info" size={14} /><span>{note}</span></p> : null}
      <div className="pm-intents" role="group" aria-labelledby={`${id}-direct`}>
        <span id={`${id}-direct`} className="pm-intents-label">{t('pending.unified.direct')}</span>
        <span className="pm-intents-list">
          {options.map(o => (
            <Button key={o.id} variant="quiet" className="pm-intent" unavailable={unavailable} autoFocus={o === options[0]} onClick={o.onPick}>{o.text}</Button>
          ))}
        </span>
      </div>
      <div className="pm-edit-foot">
        <span className="pm-edit-hint" />
        <Button variant="ghost" onClick={onClose}>{t('pending.cancel')}</Button>
      </div>
    </div>
  )
}

/** 最近删除的保留天数（视图里配置的保留期，旧视图没有时按缺省）：由列表给出。 */
export const RetentionDays = createContext(retentionDays(RETENTION_MS))

/** 写了保留天数的几句，保留 1 天时换单数那一条。 */
const ONE_DAY = {
  'pending.unified.conflict.drop': 'pending.unified.conflict.drop.one',
  'pending.unified.vertical.delete': 'pending.unified.vertical.delete.one',
  'pending.unified.expired.plan': 'pending.unified.expired.plan.one',
  'pending.unified.redundancy.baselinePlan': 'pending.unified.redundancy.baselinePlan.one',
} as const satisfies Partial<Record<LocaleKey, LocaleKey>>

/** 按保留天数写这几句。 */
export function useDaysText(): (key: keyof typeof ONE_DAY, params?: Record<string, string | number>) => string {
  const t = useT()
  const days = useContext(RetentionDays)
  return (key, params = {}) => t(days === 1 ? ONE_DAY[key] : key, { ...params, days })
}

/**
 * 同一范围的几条「其他处理」：提问、「直接处理」、要求框。写了要求点「交给模型整理」，卡片换成整理所选的三步，要求带过去、直接开始出计划。
 * 展开时问借来的会话用哪个模型：问到拿不到时卡片换成不能交给模型的那一排直接处理。
 */
export function BatchRequestPanel({ session, count, label, options, example, unavailable, onClose, onSubmit }: {
  session: BorrowedSession
  /** 交给模型的条数（说明句里写）。 */
  count: number
  label: string
  options: readonly Option[]
  example?: LocaleKey | undefined
  unavailable: string | undefined
  onClose: () => void
  onSubmit: (request: string) => void
}) {
  const t = useT()
  const id = useId()
  // 展开时才问（每个会话只问一次）；卡片按问到的结果决定还给不给这块
  useGateway().useModel(session)
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  const [request, setRequest] = useState('')
  const isEmpty = request.trim() === ''
  return (
    <div ref={root} className="pm-edit pm-proposal" onKeyDown={closeOnEscape(onClose)}>
      <RequestBox
        id={id}
        label={label}
        value={request}
        onChange={setRequest}
        intents={options.length > 0 ? optionIntents(options) : undefined}
        intentsLabel={t('pending.unified.direct')}
        onPick={pickOption(options)}
        unavailable={unavailable}
        placeholder={placeholderOf(example, t)}
      />
      <p className="pm-model-note"><Icon name="info" size={14} /><span>{count === 2 ? t('pending.unified.batchNote.two') : t('pending.unified.batchNote', { n: count })}</span></p>
      <div className="pm-edit-foot">
        <span className="pm-edit-hint" />
        <Button variant="ghost" onClick={onClose}>{t('pending.cancel')}</Button>
        <Button variant="primary" unavailable={unavailable ?? (isEmpty ? t('pending.unified.emptyRequest') : undefined)} onClick={() => { onSubmit(request.trim()) }}>{t('pending.unified.handOff')}</Button>
      </div>
    </div>
  )
}

export const unifiedCss = `
/* 描边卡：同冲突卡宽版的 A、B 两张。两栏等高（按较高一栏拉齐），栏内正文顶部对齐、信息行沉到栏底 */
.pm-unified-box, .pm-conflict-side.pm-unified-box { display: flex; flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 14px; border: .5px solid var(--pm-line-card); border-radius: var(--dsw-radius-lg, 16px); min-width: 0; }
.pm-unified-box > .pm-conflict-body { flex: 1; display: flex; flex-direction: column; }
.pm-unified-box > .pm-conflict-body > .pm-mc { flex: 1; justify-content: flex-start; }
.pm-unified-box .pm-mc-metarow, .pm-unified-box .pm-mc > .pm-mc-meta { margin-top: auto; }
/* 栏头：字母 A / B 和推荐标签（「建议留作当前」等）、指令文件栏的「指令文件」 */
.pm-unified-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pm-unified-label { font-size: 12px; line-height: 22px; color: var(--pm-text-2); }
.pm-unified-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: stretch; gap: 16px; }
@container pm-page (max-width: 720px) { .pm-unified-pair { grid-template-columns: minmax(0, 1fr); } }
@container pm-main (max-width: 640px) { .pm-unified-pair { grid-template-columns: minmax(0, 1fr); } }
/* 卡底一行靠右：主按钮在前 */
.pm-unified-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.pm-unified-actions .pm-soft-confirm { flex: 0 1 auto; flex-wrap: wrap; min-width: 0; row-gap: 2px; white-space: normal; }
.pm-unified-actions .pm-soft-confirm-links { flex: none; white-space: nowrap; }
`
