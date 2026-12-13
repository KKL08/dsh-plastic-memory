/**
 * 待处理卡统一排法的共用件：正文是一张或左右两张描边卡（两张时带 A、B，栏头是字母和推荐标签），信息行末尾是「打开文件」的纯图标按钮；
 * 下面是主题色浅底的建议块（「建议：」做什么，「理由：」为什么）；卡底一行左边是采纳后会怎样，靠右只有两个按钮：主按钮「按建议处理」、次按钮「其他处理」。
 * 「其他处理」展开的面板按处理方式分「直接处理」「交给模型处理」两块，排法由 OtherPanel（model-edit.tsx）统一给；
 * 卡种只给直接选项（Option，带性质）和常用要求（COMMON_REQUESTS 里挑一份）。
 * 不能交给模型时（card-edit.ts canHandToModel）没有交给模型那一块，只有一句原因和直接处理（OptionsPanel）。
 */
import { createContext, useContext, useId, useRef, useState, type ReactNode } from 'react'
import type { BaselineLine, MemoryCard as MemoryCardData, ProposalAction } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT, type Translate } from '../i18n.tsx'
import { SINGLE_INTENTS, type Intent } from '../library/intents.ts'
import type { LocaleKey } from '../locales.ts'
import { Button } from '../ui/Button.tsx'
import { BaselineSide, RulingSide } from '../ui/ConflictRuling.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { closeOnEscape } from './edit-modes.tsx'
import { OtherPanel } from './model-edit.tsx'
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
 * 两条对照：左右两栏，栏头带 A / B 和推荐标签，等高、正文顶部对齐，栏里不放按钮（待处理的卡里栏不描边）。读不到的一方写一句说明。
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

/** 建议块：主题色浅底，「建议：」写按建议处理会做什么（后果不写在这里，写在卡底 ActionRow 的 note），「理由：」写为什么；after 跟在建议下面（稿、改动）。 */
export function PlanBlock({ suggestion, reason, after }: { suggestion: ReactNode; reason?: ReactNode; after?: ReactNode }) {
  return (
    <div className="pm-suggestion pm-plan">
      <PlanSection label="pending.plan.suggestion" after={after}>{suggestion}</PlanSection>
      {reason !== undefined ? <PlanSection label="pending.plan.why">{reason}</PlanSection> : null}
    </div>
  )
}

/**
 * 卡底一行：左边是按建议处理的后果说明（note，没有不画），按钮靠右：次按钮「其他处理」在前，
 * 主按钮（缺省「按建议处理」，没有建议时由卡片换成「给出建议」或不给）在最右。说明和按钮放不下一行时说明在上、按钮在下，按钮不被挤压。
 */
export function ActionRow({ primary, onOther, unavailable, note }: {
  primary?: { label?: ReactNode; onClick: () => void; unavailable?: string | undefined } | undefined
  onOther: (() => void) | undefined
  unavailable: string | undefined
  note?: string | undefined
}) {
  const t = useT()
  return (
    <div className="pm-unified-actions">
      {note !== undefined ? <p className="pm-unified-consequence">{note}</p> : null}
      {onOther !== undefined ? <Button unavailable={unavailable} onClick={onOther}>{t('pending.unified.other')}</Button> : null}
      {primary !== undefined
        ? <Button variant="primary" unavailable={primary.unavailable ?? unavailable} onClick={primary.onClick}>{primary.label ?? t('pending.unified.apply')}</Button>
        : null}
    </div>
  )
}

/**
 * 「直接处理」的一项：点了交给卡片（原位确认、先选当前那条由卡片管）。nature 是它点下去实际怎么走，面板按它写那一块的说明：
 * 缺省是点了当场发命令；confirm 是还要第二步（删除、都保留、记成例外先原位确认，新的替换旧的先选留作当前的那条）；
 * manual 是打开手改面板、自己改原文。
 */
export interface Option { id: string; text: string; onPick: () => void; nature?: 'confirm' | 'manual' }

/** 输入区的提问：按卡上有几条记忆。 */
export function askOf(count: number, t: Translate): string {
  return t(count === 1 ? 'pending.unified.ask.one' : count === 2 ? 'pending.unified.ask.pair' : 'pending.unified.ask.many')
}

const MERGE = { id: 'merge', label: 'pending.proposal.merge', template: 'pending.proposal.merge.template' } as const
const DROP_PROJECT = { id: 'drop-project', label: 'pending.unified.req.dropProject', template: 'pending.unified.req.dropProject.template' } as const
const [COMPRESS, CLARIFY, CORRECT, SUPPLEMENT] = SINGLE_INTENTS

/**
 * 各卡「交给模型处理」里的常用要求，按显示顺序：点了只把模板填进要求框（替换原有内容），不发命令。
 * 卡种只在这里挑一份，排法由面板给；没有这一项的卡（放错层的全局→项目、三条以上的重复）不出那一行。
 */
export const COMMON_REQUESTS = {
  horizontal: [MERGE, { id: 'one-wins', label: 'pending.unified.req.oneWins', template: 'pending.unified.req.oneWins.template' }],
  vertical: [
    { id: 'rewrite', label: 'pending.vertical.rewrite', template: 'pending.vertical.rewrite.template' },
    { id: 'as-exception', label: 'pending.unified.req.exception', template: 'pending.unified.req.exception.template' },
  ],
  held: [MERGE, { id: 'merge-scopes', label: 'pending.unified.req.mergeScopes', template: 'pending.unified.req.mergeScopes.template' }],
  missed: [{ id: 'merge-missed', label: 'pending.unified.req.merge', template: 'pending.unified.req.mergeMissed.template' }],
  promote: [DROP_PROJECT],
  redundancyPair: [{ id: 'merge-pair', label: 'pending.unified.req.merge', template: 'pending.unified.req.mergePair.template' }],
  redundancyBaseline: [{ id: 'only-diff', label: 'pending.unified.req.onlyDiff', template: 'pending.unified.req.onlyDiff.template' }],
  expired: [{ id: 'now-doing', label: 'pending.unified.req.nowDoing', template: 'pending.unified.req.nowDoing.template' }],
  stale: [CORRECT, SUPPLEMENT],
  bloat: [COMPRESS],
  unclear: [CLARIFY, SUPPLEMENT],
  toGlobal: [DROP_PROJECT],
  /** 记忆梦境的稿卡（新建稿、细化稿）：纠正、补充稿的内容。 */
  dreamDraft: [CORRECT, SUPPLEMENT],
} as const satisfies Record<string, readonly Intent[]>

/**
 * 「交给模型处理」里去掉和建议是同一件事的那项常用要求：卡上的建议本身就是交给模型做的处理时（融合、改写、压缩、改清楚、合成一条），
 * 按建议处理已经是它，面板里不再重复给。suggested 是建议对应的那项常用要求的 id，建议不是交给模型做的、或没有建议时不给。
 */
export function requestsBesideSuggestion(requests: readonly Intent[], suggested: string | undefined): readonly Intent[] {
  return requests.filter(r => r.id !== suggested)
}

/**
 * 冲突类卡片的常用要求要模型出哪种结论：融合类（「以一条为准」也要把另一条的一部分留进来）是 merge，改写类是 rewrite。
 * 卡片按 conflictModelActions 的结论集合去掉出不了的那几项（conflictRequestsOf）。
 */
export const CONFLICT_REQUEST_ACTION: Readonly<Record<string, ProposalAction>> = {
  'merge': 'merge',
  'one-wins': 'merge',
  'merge-scopes': 'merge',
  'rewrite': 'rewrite',
  'as-exception': 'rewrite',
}

/**
 * 不能交给模型时的「其他处理」：提问、一句原因、「直接处理」，底栏「取消」。
 */
export function OptionsPanel({ label, options, confirm, note, unavailable, onClose }: {
  label: string
  options: readonly Option[]
  /** 直接处理那一排换成的原位确认（见 OtherPanel）。 */
  confirm?: ReactNode
  /** 为什么不能交给模型。 */
  note?: string | undefined
  unavailable: string | undefined
  onClose: () => void
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  return (
    <div ref={root} className="pm-edit pm-proposal" onKeyDown={closeOnEscape(onClose, unavailable !== undefined)}>
      <OtherPanel id={id} ask={label} options={options} confirm={confirm} blocked={note} unavailable={unavailable} onClose={onClose} />
    </div>
  )
}

/**
 * 删掉的记忆在最近删除里留几天：由待处理列表按它正在显示的那份待处理视图给出。
 * 没有缺省值：漏接提供点的卡在 useDaysText 里直接报错，不按缺省天数写出和设置不符的天数。
 */
export const RetentionDays = createContext<number | undefined>(undefined)

/** 写了保留天数的几句，保留 1 天时换单数那一条。 */
const ONE_DAY = {
  'pending.unified.conflict.drop': 'pending.unified.conflict.drop.one',
  'pending.unified.vertical.delete': 'pending.unified.vertical.delete.one',
  'pending.unified.deleteAfter': 'pending.unified.deleteAfter.one',
  'pending.result.asVersionsBody': 'pending.result.asVersionsBody.one',
  'pending.result.asVersionsBodyUnnamed': 'pending.result.asVersionsBodyUnnamed.one',
} as const satisfies Partial<Record<LocaleKey, LocaleKey>>

/** 按保留天数写这几句。 */
export function useDaysText(): (key: keyof typeof ONE_DAY, params?: Record<string, string | number>) => string {
  const t = useT()
  const days = useContext(RetentionDays)
  // 上下文在类型上强制不了提供者，漏接（或提供点还没有天数）只能在渲染时暴露
  if (days === undefined) throw new Error('plastic-memory: useDaysText needs a RetentionDays provider with a value')
  return (key, params = {}) => t(days === 1 ? ONE_DAY[key] : key, { ...params, days })
}

/**
 * 同一范围的几条「其他处理」：直接处理、要求框。写了要求点「交给模型整理」，卡片换成整理所选的三步，要求带过去、直接开始出计划。
 * 展开时问借来的会话用哪个模型：问到拿不到时卡片换成不能交给模型的那一排直接处理。
 */
export function BatchRequestPanel({ session, count, label, options, confirm, requests, unavailable, onClose, onSubmit }: {
  session: BorrowedSession
  /** 实际交给模型的条数（说明里写）。 */
  count: number
  label: string
  options: readonly Option[]
  /** 直接处理那一排换成的原位确认（见 OtherPanel）。 */
  confirm?: ReactNode
  /** 常用要求（COMMON_REQUESTS 里的一份）。 */
  requests: readonly Intent[]
  unavailable: string | undefined
  onClose: () => void
  onSubmit: (request: string) => void
}) {
  const id = useId()
  // 展开时才问（每个会话只问一次）；卡片按问到的结果决定还给不给这块
  const model = useGateway().useModel(session)
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  const [request, setRequest] = useState('')
  return (
    <div ref={root} className="pm-edit pm-proposal" onKeyDown={closeOnEscape(onClose, unavailable !== undefined)}>
      <OtherPanel
        id={id}
        ask={label}
        options={options}
        confirm={confirm}
        unavailable={unavailable}
        handOff={{ kind: 'plan', count, requests, value: request, onChange: setRequest, model, onSubmit: () => { onSubmit(request.trim()) } }}
        onClose={onClose}
      />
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
/* 卡底一行靠右：次按钮在前，主按钮在最右 */
.pm-unified-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
/* 后果说明占按钮左边余下的宽度，至少留 12em：再窄就整行放在按钮上面，按钮折到下一行靠右 */
.pm-unified-consequence { flex: 1 1 12em; min-width: 0; margin: 0 auto 0 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
@container pm-main (max-width: 640px) { .pm-unified-consequence { flex-basis: 100%; } }
.pm-unified-actions .pm-soft-confirm { flex: 0 1 auto; flex-wrap: wrap; min-width: 0; row-gap: 2px; white-space: normal; }
.pm-unified-actions .pm-soft-confirm-links { flex: none; white-space: nowrap; }
`
