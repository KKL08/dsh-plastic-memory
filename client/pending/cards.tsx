/**
 * 待处理的各类卡（PRD 5.2；建议整理见 spec「建议整理的动作」）与处理后留在原位的结果卡。每张卡动手前写清后果；动作经 useCardAction（命令往返模块）发命令，
 * 成功后把结果（Outcome）交给列表，由列表在原位换成结果卡。
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  CONFLICT_ACTION_VERDICTS, CONFLICT_DIRECT_VERDICTS, conflictDirectVerdicts, conflictModelActions, isGlobalProjectPair, MAX_BATCH_EDIT, MODEL_EDIT_ADVICE_TYPES, mergeKeeperIndex, PENDING_LEVEL_OF_KIND, sameScope, relaxedCap, scopeOfMemory, verdictOfAction,
  type AdviceType, type IgnorableAdviceType, type MemoryCard as MemoryCardData, type MemoryCommand, type ModelEditAdviceType, type PendingItem, type ProposalOp, type ProposalSource,
  type RequestedProposal, type ResolveVerdict, type Scope, type SourceCheck,
} from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { belongsTo } from '../session-pick.ts'
import { baseName, formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { isMac } from '../path.ts'
import { AdviceNote, ResultLine } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { ConflictRuling, VerticalConflictRuling } from '../ui/ConflictRuling.tsx'
import { DismissButton } from '../ui/DismissButton.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { CommandFeedback, DeleteWithConfirm, SecretDeleteConfirm, SoftDeleteConfirm } from '../command/confirm.tsx'
import type { EditCommand, Failure } from '../command/protocol.ts'
import { useCommandRunner, type RunHandlers } from '../command/useCommandRunner.ts'
import { EditPanel, type EditDraft } from './edit.tsx'
import { EditModes } from './edit-modes.tsx'
import { BatchEdit, toBatchItems, type BatchApplication } from '../library/batch-edit.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { baseOf, draftOf, isEditable } from './card-edit.ts'
import { ModelEditPanel } from './model-edit.tsx'
import { MovePanel } from './move.tsx'
import { candidatesOf, DIRECT_LABEL, ProposalRequest, useRequestSlot, VERTICAL_CANDIDATES, type DirectVerdict } from './proposal.tsx'
import { ChoicePanel } from './choice.tsx'
import { BatchSuggesting, SuggestionBlock } from './suggestion.tsx'
import { CopyButton, RuleEditConfirm, type RuleEditPrepared } from './rule-edit.tsx'

type Item<K extends PendingItem['kind']> = Extract<PendingItem, { kind: K }>

/** 一次动作的结果，结果卡按它写文案、决定能不能撤销。 */
export type Outcome =
  /**
   * isUnrecorded：两边都留但结论没记下（见命令结果 isUnrecorded），没有可撤销的条目。isHardDeleted：败方含密钥、已彻底删除，没有撤销。
   * source：落盘的是哪种处理方案（横向冲突）——采纳模型的建议，结果卡写「按模型建议处理」；补充要求生成的，写「按你的要求处理」；缺省是用户直接选的。
   * current：「新的替换旧的」时留作当前状态的那条（另一条并进它的历史版本）。体检的四种新发现也用它（忽略、「都保留，不算冲突」、「新的替换旧的」）。
   */
  | { kind: 'resolved'; verdict: ResolveVerdict; current?: string; isUnrecorded?: true; isHardDeleted?: true; source?: ProposalSource }
  /**
   * 融合成一条（横向冲突，采纳融合建议或按要求生成的融合方案，source 同上）：keeper 是写进融合稿的那条，按融合后的样子显示；keep、drop 是它和被并入的那条融合前的名称（结果卡用名称指代，不用 A / B）。
   * isPartial：只完成了一部分（被并入的那条没删）；decisionId 是仍可撤销的那一笔（融合稿还在时有），没有就不能撤。
   */
  | { kind: 'plan-merged'; source: ProposalSource; keeper: MemoryCardData; keep: string; drop: string; partial?: MergePartial; decisionId?: string }
  /**
   * 改写这条记忆（垂直冲突，采纳改写建议或按要求生成的改写方案，source 同上）：memory 按改写后的样子显示。
   * isPartial：没有做完（改写没退干净）；decisionId 是仍可撤销的那一笔（有才能撤）。
   */
  | { kind: 'plan-rewritten'; source: ProposalSource; memory: MemoryCardData; isPartial?: true; decisionId?: string }
  /** 改了指令文件里的一句（垂直冲突，source 同上）：记忆不动；operationId 交给撤销。 */
  | { kind: 'rule-edited'; source: ProposalSource; fileName: string; operationId: string }
  /** decisionId：撤销用的账本条目（按记忆 id 提升时由命令结果带回；提升候选用条目自己的）。memoryId：跨项目重复里提升的是哪一条。 */
  | { kind: 'promoted'; target: 'global' | 'agents-md'; decisionId?: string; memoryId?: string }
  /** 全局记忆移到了 workspacePath 那个项目；decisionId 是撤销用的账本条目，filePath 是移过去之后的文件。 */
  | { kind: 'moved'; workspacePath: string; decisionId?: string; filePath?: string }
  | { kind: 'kept-local' }
  | { kind: 'hard-deleted' }
  | { kind: 'dismissed' }
  | { kind: 'raised'; budget: number }
  | { kind: 'confirmed' }
  /** 软删进了最近删除：撤销发 restore，带删的那一份。 */
  | { kind: 'deleted'; memoryId: string; scope: Scope | undefined }
  /** 建议整理的忽略：撤销发 unignore-advice，带同样的类型和记忆 id。 */
  | { kind: 'ignored'; type: IgnorableAdviceType; memoryIds: string[] }
  /** 手动改、手动合并：结果行写名称和字数变化；filePath 是写完后的文件（改了名称文件名会跟着变）。 */
  | { kind: 'edited' | 'merged'; decisionId?: string; name: string; fromChars: number; toChars: number; filePath?: string }
  /** 三条以上内容重复的「合并」（整理所选的三步）：改写、删除了几条；decisionId 是撤销用的账本条目（撤销全部）。 */
  | { kind: 'tidied'; decisionId?: string; rewrites: number; deletes: number }
  /** 「几个项目另有规定」卡上的「保留」：撤销带这次保留的身份（keepId）。 */
  | { kind: 'kept-default'; keepId: string }

export interface CardProps<K extends PendingItem['kind']> {
  item: Item<K>
  session: BorrowedSession
  now: number
  typeLabel: (type: string) => string
  onDone: (outcome: Outcome) => void
  /** 这一条正在别处处理或刚处理完，什么都没动（命令往返的 handled-elsewhere）：由列表在卡片外提示。 */
  onRefused: () => void
}

/** 一张卡的动作：共用一个 key，在途、等确认、失败都记在这张卡上，反馈画在卡片底部。 */
export interface CardAction {
  run(command: MemoryCommand): void
  /** 按钮不可用的原因：没有会话、正在处理、等确认。 */
  unavailable: string | undefined
  /** 命令以外的失败（打开文件、写配置）也显示在同一处。 */
  fail(detail: string): void
  feedback: ReactNode
}

const CARD = 'card'

/**
 * isPaused：这张卡此刻整张不发命令（冲突卡正在生成建议）。命令一律不发；等确认的（跨项目「继续处理」等）收起，
 * 恢复后不自己回来；反馈不画。
 */
export function useCardAction(session: BorrowedSession, handlers: RunHandlers, isPaused = false): CardAction {
  const runner = useCommandRunner(session)
  const latest = useRef(runner)
  latest.current = runner
  useEffect(() => {
    if (isPaused) latest.current.cancel(CARD)
  }, [isPaused])
  return {
    run(command) { if (!isPaused) runner.run(CARD, command, handlers) },
    unavailable: runner.unavailable(CARD),
    fail(detail) { runner.fail(CARD, detail) },
    feedback: isPaused ? null : <CommandFeedback runner={runner} id={CARD} />,
  }
}

/** 记忆在别的项目里（相对借来的会话所在项目）时返回项目路径。 */
function otherProject(memory: MemoryCardData | null, session: BorrowedSession): string | undefined {
  if (memory?.workspacePath === undefined) return undefined
  return session.kind === 'ready' && belongsTo(session.cwd, memory.workspacePath, session.workspaces ?? {}) ? undefined : memory.workspacePath
}

/** 记忆卡上的作用域：在别的项目里写项目名，在本项目里照常写「本项目」。 */
export function projectNameOf(session: BorrowedSession): (memory: MemoryCardData) => string | undefined {
  return (memory) => {
    const other = otherProject(memory, session)
    return other === undefined ? undefined : baseName(other)
  }
}

/** 记忆文件全文 → 正文（去掉 frontmatter）。 */
function bodyOf(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text)
  return (m === null ? text : text.slice(m[0].length)).trim()
}

/** 「全部」里每张卡标题后的范围名胶囊（条目属于哪些范围）；选了具体范围时为空，不画。由列表按行给出。 */
export const ItemScopeNames = createContext<readonly string[]>([])

/** 这张卡是最近一次体检新增、这一趟还算「新」的：标题后先跟「新」胶囊。由列表按行给出。 */
export const ItemIsNew = createContext(false)

/** 记忆页处理视图里条目标题后的胶囊：「新」（ItemIsNew）在前，「全部」里的范围名（ItemScopeNames）在后。 */
export function ScopeChips() {
  const t = useT()
  const scopes = useContext(ItemScopeNames)
  const isNew = useContext(ItemIsNew)
  return (
    <>
      {isNew ? <span className="pm-pending-scope"><Chip variant="neutral">{t('pending.new')}</Chip></span> : null}
      {scopes.map((name, i) => <span key={i} className="pm-pending-scope"><Chip variant="neutral">{name}</Chip></span>)}
    </>
  )
}

/** focusable：结果卡可以接住焦点（tabIndex=-1），确认收起后原来的按钮没了就落在它上面。 */
export function Card({ marker, title, aside, focusable = false, isResult = false, children }: {
  marker?: ReactNode
  title: ReactNode
  aside?: ReactNode
  focusable?: boolean
  isResult?: boolean
  children: ReactNode
}) {
  const className = ['pm-pending-item', marker !== undefined && 'pm-pending-item--marked', isResult && 'pm-pending-item--result'].filter(Boolean).join(' ')
  return (
    <article className={className} tabIndex={focusable ? -1 : undefined}>
      <header className="pm-pending-head">
        {marker !== undefined ? <span className="pm-pending-mark">{marker}</span> : null}
        <h3 className="pm-pending-title">{title}</h3>
        <ScopeChips />
        {aside !== undefined ? <div className="pm-pending-aside">{aside}</div> : null}
      </header>
      <div className="pm-pending-body">{children}</div>
    </article>
  )
}

export function MemoryOf({ memory, session, now, typeLabel, collapsible = false, projectName, badge }: {
  memory: MemoryCardData
  session: BorrowedSession
  now: number
  typeLabel: (type: string) => string
  /** 建议卡里的记忆（pm-pending-advice-memories）固定限 3 行、不展开，不传。 */
  collapsible?: boolean
  /** 作用域一律写这个项目名（跨项目重复）；缺省时只在别的项目里写项目名。 */
  projectName?: string | undefined
  /** 跟在原文末尾的标注（「建议留作当前」）。 */
  badge?: ReactNode
}) {
  return <MemoryCard memory={memory} now={now} typeLabel={typeLabel(memory.type)} projectName={projectName ?? projectNameOf(session)(memory)} collapsible={collapsible} badge={badge} />
}

/** 卡片标题；处理前的卡和处理后的结果卡共用，别的项目里的提升候选两处都写项目名。 */
export function titleOf(item: PendingItem, t: Translate, session: BorrowedSession): string {
  switch (item.kind) {
    case 'secret': return t('pending.secret.title')
    case 'conflict-horizontal': return item.summary || t('conflict.title')
    case 'conflict-vertical': return item.summary || t('conflict.title')
    case 'promote-candidate': {
      const other = otherProject(item.memory, session)
      return other !== undefined ? t('pending.promote.titleIn', { name: baseName(other) }) : t('pending.promote.title')
    }
    case 'overflow': return t('pending.overflow.title')
    case 'unreadable-file': return t('pending.unreadable.title')
    case 'advice': return t(ADVICE_COPY[item.type].title)
    case 'missed-change': return t('pending.missed.title')
    case 'exception': return t(item.baselineRef !== undefined ? 'pending.exception.titleBaseline' : 'pending.exception.title')
    case 'premise-changed': return t('pending.premise.title')
    case 'cross-duplicate': return t('pending.crossDup.title')
    case 'important-pending': return t(heldTitleKey(item))
    case 'global-default': return t('pending.globalDefault.title', { n: formatNumber(item.projects.length) })
  }
}

/** 「重要、等你定」的标题：按没有直接处理的原因；锁定的再按原来是哪种发现。 */
function heldTitleKey(item: Item<'important-pending'>): LocaleKey {
  if (item.cause === 'important') return 'pending.held.title.important'
  return item.fromKind === 'conflict' ? 'pending.held.title.lockedConflict' : 'pending.held.title.lockedMissed'
}

// —— 密钥 ——

export function SecretCard({ item, session, now, typeLabel, onDone }: CardProps<'secret'>) {
  const t = useT()
  const gateway = useGateway()
  const action = useCardAction(session, { onOk: () => { onDone({ kind: 'hard-deleted' }) } })
  /** 本机临时展开的原文：只在这个组件的内存里，收起或离开页面就没了。 */
  const [revealed, setRevealed] = useState<string | null | undefined>(undefined)
  const [confirming, setConfirming] = useState(false)
  const { memory } = item
  const show = () => {
    if (session.kind !== 'ready') return
    void gateway.readFile(session.sessionId, memory.filePath).then((text) => { setRevealed(text === undefined ? null : bodyOf(text)) })
  }
  const open = () => { void gateway.openPath(memory.filePath, 'open').then((ok) => { if (!ok) action.fail(t('pending.openFailed')) }) }
  return (
    <Card marker={<StatusMarker kind="secret" label={t('marker.secret')} />} title={t('pending.secret.title')}>
      <MemoryOf session={session} memory={typeof revealed === 'string' ? { ...memory, content: revealed } : memory} now={now} typeLabel={typeLabel} collapsible />
      {revealed === null ? <p className="pm-pending-text">{t('pending.secret.readFailed')}</p> : null}
      <AdviceNote>{t('pending.secret.body')}</AdviceNote>
      {confirming
        ? (
          <SecretDeleteConfirm
            showTitle={false}
            unavailable={action.unavailable}
            onCancel={() => { setConfirming(false) }}
            onConfirm={() => { action.run({ cmd: 'hard-delete', memoryId: memory.id, layer: scopeOfMemory(memory) }) }}
          />
        )
        : (
          <div className="pm-pending-actions">
            {typeof revealed === 'string'
              ? <Button onClick={() => { setRevealed(undefined) }}>{t('pending.secret.hide')}</Button>
              : <Button unavailable={action.unavailable} onClick={show}>{t('pending.secret.show')}</Button>}
            <Button onClick={open}>{t('pending.secret.rewrite')}</Button>
            <Button variant="danger" unavailable={action.unavailable} onClick={() => { setConfirming(true) }}>{t('pending.secret.delete')}</Button>
          </div>
        )}
      {action.feedback}
    </Card>
  )
}

// —— 冲突 ——

/**
 * 裁决成功 → 结果卡的 Outcome。采纳建议的命令只带建议 id，裁决由点击时卡上那份建议的结论给（adopted）；
 * 按要求应用的命令带着方案，裁决按方案的结论。
 */
export const resolvedTo = (onDone: (outcome: Outcome) => void, adopted?: ResolveVerdict): NonNullable<RunHandlers['onOk']> => (result, command) => {
  const proposal = command.cmd === 'apply-proposal' ? command.proposal : undefined
  const verdict = command.cmd === 'resolve' ? command.verdict
    : proposal !== undefined ? verdictOfAction(proposal.action)
      : command.cmd === 'apply-proposal' ? adopted : undefined
  if (verdict === undefined) return
  onDone({
    kind: 'resolved', verdict,
    ...(command.cmd === 'resolve' && command.current !== undefined ? { current: command.current } : {}),
    ...(result.isUnrecorded ? { isUnrecorded: true } : {}), ...(result.isHardDeleted ? { isHardDeleted: true } : {}),
    ...(command.cmd === 'apply-proposal' ? { source: proposal !== undefined ? 'request' : 'suggestion' } : {}),
  })
}

export function HorizontalCard({ item, session, now, typeLabel, onDone, onRefused }: CardProps<'conflict-horizontal'>) {
  const t = useT()
  const preferred = item.preferredId === undefined ? undefined
    : item.left?.id === item.preferredId ? { side: 'A', memory: item.left }
      : item.right?.id === item.preferredId ? { side: 'B', memory: item.right } : undefined
  const preferredNote = preferred === undefined ? undefined
    : t(preferred.memory.sourceMode === 'user-explicit' ? 'pending.conflict.preferredExplicit' : 'pending.conflict.preferred', { side: preferred.side })
  // 用户手动指出的：原因排在标题下第一句，偏向哪条的说明挪到下一行（这种卡没有梦境那句）
  const reason = item.isUserRaised === true ? missReasonText(item.missReason, t) : undefined
  const note = reason ?? preferredNote
  const detail = reason !== undefined ? preferredNote : item.dreamsNote === 'reviewed' ? t('pending.dreams.reviewed') : undefined
  return (
    <div className="pm-pending-item">
      <ConflictRuling
        layout="wide"
        left={item.left}
        right={item.right}
        now={now}
        title={titleOf(item, t, session)}
        note={note}
        detail={detail}
        isMemberUnlocated={item.isMemberUnlocated === true}
        typeLabel={typeLabel}
        projectName={projectNameOf(session)}
        headExtra={<>{item.isUserRaised === true ? <span className="pm-pending-scope"><Chip variant="neutral">{t('pending.raised.marker')}</Chip></span> : null}<ScopeChips /><SourceCheckChip value={item.sourceCheck} /></>}
        footer={<HorizontalActions item={item} session={session} onDone={onDone} onRefused={onRefused} />}
      />
    </div>
  )
}

/** 手动指出的那一对，体检为什么没查出来（建卡时定下的分类）。 */
function missReasonText(reason: Extract<PendingItem, { kind: 'conflict-horizontal' }>['missReason'], t: Translate): string | undefined {
  switch (reason?.kind) {
    case 'ruled-out': return t('pending.raised.ruledOut')
    case 'expired': return t('pending.raised.expired', { name: reason.name })
    case 'not-flagged': return t('pending.raised.notFlagged')
    default: return undefined
  }
}

/** 成员为空时按钮不可用的原因：视图标出这次没读到的，让先体检；其余是找不到了。 */
function missingHintOf(item: { isMemberUnlocated?: true }, t: Translate): string {
  return t(item.isMemberUnlocated === true ? 'conflict.unreadHint' : 'conflict.missingHint')
}

/** 横向冲突报出前回查出处的结果：读不到、这次没读时在标题行标出来；两边都读到（checked）是常态，不标。 */
const SOURCE_CHECK_LABEL = {
  unreadable: 'pending.source.unreadable',
  unchecked: 'pending.source.unchecked',
} as const satisfies Partial<Record<SourceCheck, LocaleKey>>

function SourceCheckChip({ value }: { value: SourceCheck | undefined }) {
  const t = useT()
  if (value !== 'unreadable' && value !== 'unchecked') return null
  return <span className="pm-pending-scope"><Chip variant="neutral">{t(SOURCE_CHECK_LABEL[value])}</Chip></span>
}

/**
 * 原位确认在问哪件事：rule 是直接处理之一（保留一方、「都保留，不算冲突」、记成例外；垂直是删除这条、都保留），
 * adopt 是采纳（只有要删的那条含高危密钥时才确认），记下确认的是哪一份建议。
 */
type Asking = { kind: 'rule'; verdict: DirectVerdict } | { kind: 'adopt'; verdict: ResolveVerdict; suggestionId: string }

/** 冲突卡发出的命令：按要求应用（request）、采纳建议（adopt）、直接处理（other）。 */
export type SentKind = 'request' | 'adopt' | 'other'
export const sentKindOf = (command: MemoryCommand): SentKind =>
  (command.cmd !== 'apply-proposal' ? 'other' : command.proposal !== undefined ? 'request' : 'adopt')

/** 「新的替换旧的」默认留作当前的那条：后记下的那条（同时记下的取 B）。 */
export function newerOf(left: MemoryCardData, right: MemoryCardData): string {
  return left.createdAt > right.createdAt ? left.id : right.id
}

/**
 * 冲突类卡片（横向冲突、「重要、等你定」）能不能交给模型生成：两条都在、都带卡片版本、都不含密钥，会话没说拿不到模型。
 * 「给出建议」「补充要求」都按它；卡上请求回过拿不到模型时，卡片另记一笔，同样按不能生成排。
 */
export function canGenerate(left: MemoryCardData | null, right: MemoryCardData | null, isModelUnavailable: boolean): boolean {
  return left !== null && right !== null && isEditable(left) && isEditable(right) && !isModelUnavailable
}

/**
 * 不能交给模型时卡上写的原因，按先后取第一条：有一方含密钥、有一方卡上没有版本（digest）、拿不到模型；
 * 垂直冲突最后是指令文件读不到（视图的 no-baseline）。成员读不到时不写（成员读不到有自己的说法）；能交给模型时为 undefined。
 */
export function blockedReasonOf(members: readonly (MemoryCardData | null)[], isModelUnavailable: boolean, t: Translate, extra?: string): string | undefined {
  if (members.some(m => m === null)) return undefined
  const present = members as readonly MemoryCardData[]
  const isVertical = present.length === 1
  const withSecret = present.flatMap((m, i) => (m.hasSecret === true ? [i === 0 ? 'A' : 'B'] : []))
  if (withSecret.length > 0) {
    return isVertical ? t('pending.suggestion.secretVertical')
      : withSecret.length === 2 ? t('pending.suggestion.secretBoth') : t('pending.suggestion.secret', { side: withSecret[0]! })
  }
  if (present.some(m => m.digest === undefined)) return t('pending.suggestion.noDigest')
  if (isModelUnavailable) return t('pending.model.unavailable')
  return extra
}

/** 融合只完成一部分时留下了什么：kept 保留方停在融合稿、已记账可撤销；changed 保留方被别处接着改过；其余情况归 other。 */
type MergePartial = 'kept' | 'changed' | 'other'
function mergePartialOf(keeperId: string, recorded: readonly string[], unrecorded: readonly string[]): MergePartial {
  if (unrecorded.length === 0 && recorded.length === 1 && recorded[0] === keeperId) return 'kept'
  if (recorded.length === 0 && unrecorded.length === 1 && unrecorded[0] === keeperId) return 'changed'
  return 'other'
}

/** 记忆在结果和后果里的称呼：名称；这一方找不到时退回卡上的 A / B。 */
const nameOf = (memory: MemoryCardData | null, side: 'A' | 'B'): string => memory?.name ?? side

/** 融合方案（建议或按要求生成的）写进哪条、哪条并入删除：按方案里的操作，不在界面上重算合并规则。keeper 换成融合后的样子，keep、drop 是两条融合前的名称。 */
export function mergeSidesOf(ops: readonly ProposalOp[], left: MemoryCardData | null, right: MemoryCardData | null) {
  const edit = ops.find(op => op.kind === 'edit')
  if (edit?.kind !== 'edit') return undefined
  const isRight = edit.memoryId === right?.id
  const keeper = isRight ? right : edit.memoryId === left?.id ? left : null
  if (keeper === null) return undefined
  const { content, name, summary, tags } = edit
  return { keeper: { ...keeper, content, name, summary, tags }, keep: keeper.name, drop: isRight ? nameOf(left, 'A') : nameOf(right, 'B') }
}

/** 融合落盘后的结果卡：只完成一部分时按回来的记忆 id 判留下了什么；decisionId 是仍可撤销的那一笔。 */
export function planMergedOf(result: { isPartial?: true; memoryIds?: string[]; unrecordedIds?: string[]; decisionId?: string }, sides: NonNullable<ReturnType<typeof mergeSidesOf>>, source: ProposalSource): Outcome {
  return {
    kind: 'plan-merged', source, ...sides,
    ...(result.isPartial === true ? { partial: mergePartialOf(sides.keeper.id, result.memoryIds ?? [], result.unrecordedIds ?? []) } : {}),
    ...(result.decisionId !== undefined ? { decisionId: result.decisionId } : {}),
  }
}

/**
 * 横向冲突卡（记忆页）A、B 下面的整块：处理建议块、说明行、按钮行（spec 故事 4–19、23、24）。
 * - 有建议时「采纳建议」（主按钮）发 apply-proposal，只带条目 id 和建议 id，一次落盘、不加确认——建议内容（融合稿也在）都在卡上，
 *   删掉的一方进最近删除、能撤销。保留一方时要删的那条含高危密钥会彻底删除，先原位确认（融合建议不会碰到：含高危密钥的不生成建议）。
 *   说明行写采纳后哪条去哪；建议回查过两条的出处时，前面先写这一句。
 * - 直接处理（保留 A、保留 B、新的替换旧的、都保留不算冲突；一条全局一条项目时加记成例外）不过模型：点了原位确认一句，再走现有裁决命令 resolve。
 * - 能交给模型（canGenerate）时卡面上没有直接处理：有建议是「采纳建议」「补充要求」，没有建议是「补充要求」（建议块里另有「给出建议」）；
 *   直接处理收进「补充要求」输入区的常用处理（proposal.tsx）。不能交给模型时不给「给出建议」「补充要求」，直接处理排成一排，有建议时前面是「采纳建议」。
 *   卡上的请求回 llm-unavailable 后同卡按不能交给模型排。生成中（单卡、后台、全部补上）按钮行留空，只有建议块的进度。
 *   方案的「应用」发 apply-proposal 带方案（含依据版本）；回 stale 说明两条被改过，方案作废、输入区写明原因。
 * - 采纳时服务端回 stale（建议已换了一份，或两条在建议生成后被改过）：什么都没动。卡上这份建议当作失效，建议块写明原因、
 *   退化成没有建议的样子；视图带来另一份建议（id 不同）时照常显示。
 */
function HorizontalActions({ item, session, onDone, onRefused }: Pick<CardProps<'conflict-horizontal'>, 'item' | 'session' | 'onDone' | 'onRefused'>) {
  const t = useT()
  const gateway = useGateway()
  const { horizontal } = CONFLICT_ACTION_VERDICTS
  const [staleId, setStaleId] = useState<string | undefined>(undefined)
  const [asking, setAsking] = useState<Asking | undefined>(undefined)
  /** 点了「新的替换旧的」、正在选留作当前的那条。 */
  const [isPickingVersions, setPickingVersions] = useState(false)
  /** 卡上的请求回过拿不到模型的那个会话：换了会话不再算。 */
  const [modelGoneIn, setModelGoneIn] = useState<string | undefined>(undefined)
  const isModelGone = session.kind === 'ready' && modelGoneIn === session.sessionId
  /** 单卡「给出建议」在途。 */
  const [isSuggesting, setSuggesting] = useState(false)
  const isBatchCurrent = useContext(BatchSuggesting) === item.decisionId
  /** 按要求应用回 stale 的次数：交给输入区作废手上的方案。 */
  const [voided, setVoided] = useState(0)
  /** 最近发出的是哪种命令：失败处理器拿不到命令，靠它分清 stale 是采纳建议的、按要求应用的，还是直接处理的（「新的替换旧的」）。 */
  const sent = useRef<SentKind>('other')
  // 只读这个会话已知的模型状态：页面加载时不问（问一次会在借来的会话日志里留一条记录）
  const model = gateway.useModel(session, { shouldAsk: false })
  const isStale = staleId !== undefined && (item.suggestion === undefined || item.suggestion.id === staleId)
  const suggestion = isStale ? undefined : item.suggestion
  const adopted = suggestion === undefined ? undefined : verdictOfAction(suggestion.action)
  const merging = suggestion?.action === 'merge' ? mergeSidesOf(suggestion.ops, item.left, item.right) : undefined
  const { left, right } = item
  const isModelUnavailable = model.status === 'unavailable' || isModelGone
  const canRequest = canGenerate(left, right, isModelUnavailable)
  const slot = useRequestSlot(item.decisionId, canRequest)
  /** 正在给这张卡生成建议（单卡、「全部补上」轮到、后台生成）：整张卡不发命令，开着的确认和选版本收起。 */
  const isGenerating = isSuggesting || (suggestion === undefined && (item.isGeneratingSuggestion === true || isBatchCurrent))
  useEffect(() => {
    if (!isGenerating) return
    setAsking(undefined)
    setPickingVersions(false)
  }, [isGenerating])
  const action = useCardAction(session, {
    onOk: (result, command) => {
      const proposal = command.cmd === 'apply-proposal' ? command.proposal : undefined
      const sides = proposal === undefined ? (command.cmd === 'apply-proposal' ? merging : undefined)
        : proposal.action === 'merge' ? mergeSidesOf(proposal.ops, left, right) : undefined
      if (sides === undefined) { resolvedTo(onDone, adopted)?.(result, command); return }
      onDone(planMergedOf(result, sides, proposal !== undefined ? 'request' : 'suggestion'))
    },
    // 条目已在别处处理：手上的方案一并丢掉
    onHandledElsewhere: () => { slot.close(); onRefused() },
    // 采纳建议、按要求应用回 stale 是建议或方案作废；直接处理（「新的替换旧的」）回 stale 照常在卡上写原因。
    // 处理器按点击时那一次渲染取，记下的是当时卡上那份建议
    onFailed: (failure) => {
      if (failure.code !== 'stale' || sent.current === 'other') return false
      if (sent.current === 'request') { setVoided(n => n + 1); return true }
      if (suggestion === undefined) return false
      setStaleId(suggestion.id)
      return true
    },
  }, isGenerating)
  const run = (command: MemoryCommand) => {
    sent.current = sentKindOf(command)
    action.run(command)
  }
  const reason = action.unavailable ?? (left === null || right === null ? missingHintOf(item, t) : undefined)
  const isRequesting = canRequest && slot.isOpen
  const blocked = canRequest ? undefined : blockedReasonOf([left, right], isModelUnavailable, t)
  const noSuggestion = item.noSuggestion ?? (isStale ? { code: 'not-generated' as const } : undefined)
  /** 没有建议、能交给模型时，「给出建议」「补充要求」那一行由建议块画在说明行下面。 */
  const isRowInSuggestion = canRequest && suggestion === undefined && noSuggestion !== undefined
  // 成员读不到时照旧列全部直接处理（都不能点）；读得到时记成例外只给一条全局、一条项目的一对
  const directVerdicts = left === null || right === null ? CONFLICT_DIRECT_VERDICTS : conflictDirectVerdicts(undefined, isGlobalProjectPair(left.scope, right.scope))
  const giveUp = () => { setModelGoneIn(session.kind === 'ready' ? session.sessionId : undefined); slot.close() }
  /** 每种裁决留哪边、删哪边；两边都留的不删。 */
  const sides = (verdict: ResolveVerdict) => (verdict === horizontal.keepA ? { keep: 'A', drop: 'B', loser: right } as const
    : verdict === horizontal.keepB ? { keep: 'B', drop: 'A', loser: left } as const : undefined)
  const isPurge = (verdict: ResolveVerdict) => sides(verdict)?.loser?.hasSecret === true
  const adopt = () => {
    if (suggestion !== undefined) run({ cmd: 'apply-proposal', decisionId: item.decisionId, suggestionId: suggestion.id })
  }
  const rule = (verdict: DirectVerdict) => { run({ cmd: 'resolve', decisionId: item.decisionId, verdict }) }
  /** 直接处理（按钮行或常用处理）：「新的替换旧的」先选留作当前的那条，其余原位确认。 */
  const pick = (verdict: DirectVerdict) => {
    if (verdict === horizontal.asVersions) setPickingVersions(true)
    else setAsking({ kind: 'rule', verdict })
  }
  const send = (ask: Asking) => {
    setAsking(undefined)
    if (ask.kind === 'rule') { rule(ask.verdict); return }
    // 确认框开着时卡上的建议换了或没了：确认的是那一份，不拿它去采纳另一份，按失效处理
    if (suggestion?.id === ask.suggestionId) adopt()
    else setStaleId(ask.suggestionId)
  }

  // 采纳后果用名称指代被删的那条：说明行离 A、B 两张卡有一段距离
  const adoptNote = merging !== undefined ? t('pending.conflict.adoptNote', { drop: merging.drop })
    : adopted === undefined ? undefined
    : adopted === horizontal.keepBoth ? t('pending.conflict.adoptNoteKeepBoth')
      : t(isPurge(adopted) ? 'pending.conflict.adoptNotePurge' : 'pending.conflict.adoptNote', { drop: nameOf(sides(adopted)!.loser, sides(adopted)!.drop) })
  // 两条都回查到出处时说明行先交代一句（由服务端按实际放进提示词的片段定）；没回查到就不提
  const sourced = suggestion?.isSourced === true ? t('pending.suggestion.sourced') : undefined
  // 输入区开着时说明行写的是采纳建议的后果，先收起，免得和方案的去向混在一起
  const note = isRequesting ? undefined : sourced === undefined ? adoptNote : adoptNote === undefined ? sourced : t('conflict.twoSentences', { first: sourced, second: adoptNote })
  const hasAdopt = adopted !== undefined || merging !== undefined
  /** 两边都留的直接处理的原位确认：问句和确认按钮。 */
  const keepPair = {
    [horizontal.notConflict]: { question: t('pending.conflict.confirmNotConflict'), label: t('pending.conflict.notConflict') },
    [horizontal.exception]: { question: t('pending.conflict.confirmException'), label: t('pending.conflict.exception') },
  } as Partial<Record<ResolveVerdict, { question: string; label: string }>>

  let row: ReactNode = null
  if (asking !== undefined && isPurge(asking.verdict)) {
    const { keep, drop } = sides(asking.verdict)!
    row = (
      <SecretDeleteConfirm
        showTitle={false}
        body={t('pending.conflict.confirmPurge', { keep, drop })}
        unavailable={action.unavailable}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking) }}
      />
    )
  } else if (asking !== undefined) {
    const side = sides(asking.verdict)
    const pair = keepPair[asking.verdict]
    row = (
      <div className="pm-conflict-actions">
        <SoftDeleteConfirm
          question={side === undefined ? pair?.question : t('pending.conflict.confirmKeep', { keep: side.keep, drop: side.drop })}
          confirmLabel={side === undefined ? pair?.label : t(side.keep === 'A' ? 'pending.conflict.keepA' : 'pending.conflict.keepB')}
          onCancel={() => { setAsking(undefined) }}
          onConfirm={() => { send(asking) }}
        />
      </div>
    )
  } else if (isPickingVersions && left !== null && right !== null) {
    row = (
      <ChoicePanel
        legend={t('pending.versions.pick')}
        options={[
          { value: left.id, label: t('pending.versions.side', { side: 'A', name: left.name }) },
          { value: right.id, label: t('pending.versions.side', { side: 'B', name: right.name }) },
        ]}
        initial={newerOf(left, right)}
        hint={t('pending.versions.hint')}
        confirmLabel={t('pending.conflict.asVersions')}
        unavailable={reason}
        onCancel={() => { setPickingVersions(false) }}
        onConfirm={(current) => {
          setPickingVersions(false)
          run({ cmd: 'resolve', decisionId: item.decisionId, verdict: horizontal.asVersions, current })
        }}
      />
    )
  } else if (!isRequesting && !isGenerating && !isRowInSuggestion) {
    row = (
      <div className="pm-conflict-actions">
        {hasAdopt
          ? (
            <Button variant="primary" unavailable={reason} onClick={() => { if (adopted !== undefined && isPurge(adopted) && suggestion !== undefined) setAsking({ kind: 'adopt', verdict: adopted, suggestionId: suggestion.id }); else adopt() }}>
              {t('pending.conflict.adopt')}
            </Button>
          )
          : null}
        {canRequest
          ? null
          : directVerdicts.map(verdict => (
            <Button key={verdict} unavailable={reason} onClick={() => { pick(verdict) }}>{t(DIRECT_LABEL[verdict])}</Button>
          ))}
        {canRequest ? <Button unavailable={reason} onClick={slot.open}>{t('pending.conflict.request')}</Button> : null}
      </div>
    )
  }
  return (
    <>
      {left !== null && right !== null
        ? (
          <SuggestionBlock
            decisionId={item.decisionId} left={left} right={right} suggestion={suggestion}
            noSuggestion={noSuggestion} isGenerating={item.isGeneratingSuggestion === true}
            // 失效的提示只在视图没有更新的原因时写：之后生成失败、模型判断不了，写视图给的原因
            notice={isStale && (item.noSuggestion === undefined || item.noSuggestion.code === 'not-generated') ? t(canRequest ? 'pending.suggestion.staleRequest' : 'pending.suggestion.stale') : undefined}
            isDreamsPending={item.dreamsNote === 'pending'}
            session={session} onRefused={onRefused}
            canGenerate={canRequest} isModelGone={isModelGone} onUnavailable={giveUp} onBusyChange={setSuggesting}
            blocked={blocked} onRequest={slot.open} isRequesting={isRequesting || asking !== undefined || isPickingVersions} requestUnavailable={reason}
          />
        )
        : null}
      {note !== undefined ? <AdviceNote label="note">{note}</AdviceNote> : null}
      {/* 有建议而不能交给模型时另起一行写原因（同「重要、等你定」卡）；没有建议时原因在建议块的说明行里 */}
      {suggestion !== undefined && blocked !== undefined ? <AdviceNote label="note">{blocked}</AdviceNote> : null}
      {isRequesting && left !== null && right !== null
        ? (
          <ProposalRequest
            decisionId={item.decisionId} left={left} right={right} session={session}
            candidates={candidatesOf(directVerdicts, conflictModelActions('horizontal'))}
            // 生成建议期间（单卡、「全部补上」轮到、后台生成）输入区收起但不卸载：写了一半的要求等生成结束后还在
            unavailable={action.unavailable} isHidden={asking !== undefined || isPickingVersions || isGenerating} voided={voided}
            discardAsk={slot.isAskingDiscard
              ? <SoftDeleteConfirm question={t('library.edit.discard')} confirmLabel={t('library.edit.discardConfirm')} onCancel={slot.keep} onConfirm={slot.discard} />
              : undefined}
            onClose={slot.close}
            onPick={pick}
            onApply={(proposal) => { run({ cmd: 'apply-proposal', decisionId: item.decisionId, proposal }) }}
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

export function VerticalCard({ item, session, now, typeLabel, onDone, onRefused }: CardProps<'conflict-vertical'>) {
  const t = useT()
  /** 此刻要应用的那一份（建议或刚生成的方案）改的是哪个指令文件里的一句；不是这种处理时为 undefined。 */
  const [ruleEditFile, setRuleEditFile] = useState<string | undefined>(undefined)
  return (
    <div className="pm-pending-item">
      <VerticalConflictRuling
        layout="wide"
        memory={item.memory}
        baselineRef={item.baselineRef}
        now={now}
        title={titleOf(item, t, session)}
        isMemberUnlocated={item.isMemberUnlocated === true}
        typeLabel={typeLabel}
        projectName={projectNameOf(session)}
        headExtra={<ScopeChips />}
        baselineNote={ruleEditFile === undefined ? undefined : t('pending.ruleEdit.cardNote', { file: ruleEditFile })}
        footer={<VerticalActions item={item} session={session} onDone={onDone} onRefused={onRefused} onRuleEditFile={setRuleEditFile} />}
      />
    </div>
  )
}

/** 改写方案（建议或按要求生成的）落到这条记忆上的样子：按方案里的改写项，不在界面上重算。 */
function rewrittenOf(ops: readonly ProposalOp[], memory: MemoryCardData | null): MemoryCardData | undefined {
  const edit = ops.find(op => op.kind === 'edit')
  if (edit?.kind !== 'edit' || memory === null || edit.memoryId !== memory.id) return undefined
  const { content, name, summary, tags } = edit
  return { ...memory, content, name, summary, tags }
}

/**
 * 垂直冲突卡（记忆页）记忆下面的整块，结构同横向（HorizontalActions）：建议块、说明行、按钮行（spec 故事 5a、32–33）。
 * - 建议三种：改写这条记忆（带改写稿，采纳走 apply-proposal、记 plan-applied、可撤销）、以文件为准删除这条（记现有裁决 keep-right）、
 *   都保留（记 keep-both）。采纳只带条目 id 和建议 id；删除时这条含高危密钥会彻底删除，先原位确认。
 *   这三种都不改指令文件；第四种「改指令文件里的这一句」（edit-rule）先发 prepare-rule-edit，原位确认块确认后才发 apply-rule-edit 改那一行。
 * - 直接处理「以文件为准，删除这条」「都保留，不算冲突」不过模型：原位确认后走裁决命令 resolve（keep-right / keep-left）。
 * - 「补充要求」同横向，常用处理多一个「改写这条记忆」（填要求）。
 * - 「给出建议」、采纳、补充要求在哪个会话里都能做：服务端按这条记忆对应的指令文件核对。
 *   采纳时服务端回 stale（建议换了一份、记忆或指令文件改过）同横向：卡上这份建议当作失效。
 * - 改指令文件里的一句：准备通过后按钮行（方案则是输入区）原位换成确认块，开着和命令在途时这张卡不发别的命令。
 *   准备或应用回内容、来源或依据失效（stale、不能改、写前发现文件变了）后，这一份不再给「采纳」「应用」，留着复制和补充要求；
 *   凭据失效、拿不到写锁、读写出错可以再点。没记上的两种结果原位写一句，不换结果卡。
 */
function VerticalActions({ item, session, onDone, onRefused, onRuleEditFile }: Pick<CardProps<'conflict-vertical'>, 'item' | 'session' | 'onDone' | 'onRefused'> & {
  /** 此刻要应用的那一份改的是哪个指令文件里的一句（标题下那一句跟着它）。 */
  onRuleEditFile: (fileName: string | undefined) => void
}) {
  const t = useT()
  const gateway = useGateway()
  const { vertical } = CONFLICT_ACTION_VERDICTS
  const [staleId, setStaleId] = useState<string | undefined>(undefined)
  const [asking, setAsking] = useState<Asking | undefined>(undefined)
  const [voided, setVoided] = useState(0)
  /** 同横向：卡上的请求回过拿不到模型的那个会话。 */
  const [modelGoneIn, setModelGoneIn] = useState<string | undefined>(undefined)
  const isModelGone = session.kind === 'ready' && modelGoneIn === session.sessionId
  const [isSuggesting, setSuggesting] = useState(false)
  const isBatchCurrent = useContext(BatchSuggesting) === item.decisionId
  const sent = useRef<SentKind>('other')
  const model = gateway.useModel(session, { shouldAsk: false })
  const { memory } = item
  const isModelUnavailable = model.status === 'unavailable' || isModelGone
  const isNoBaseline = item.noSuggestion?.code === 'no-baseline'
  // 同横向的状态表，多一种不能交给模型：指令文件读不到（视图的 no-baseline）
  const canRequest = memory !== null && isEditable(memory) && !isModelUnavailable && !isNoBaseline
  const slot = useRequestSlot(item.decisionId, canRequest)
  const isStale = staleId !== undefined && (item.suggestion === undefined || item.suggestion.id === staleId)
  const suggestion = isStale ? undefined : item.suggestion
  /** 同横向：生成建议期间整张卡不发命令，开着的确认收起。 */
  const isGenerating = isSuggesting || (suggestion === undefined && (item.isGeneratingSuggestion === true || isBatchCurrent))
  useEffect(() => {
    if (isGenerating) setAsking(undefined)
  }, [isGenerating])
  const adopted = suggestion === undefined ? undefined : verdictOfAction(suggestion.action)
  const rewriting = suggestion?.action === 'rewrite' ? rewrittenOf(suggestion.ops, memory) : undefined
  /** 输入区里手上的方案。 */
  const [proposal, setProposal] = useState<RequestedProposal | undefined>(undefined)
  /** 正在确认的那一次准备：服务端核对过的内容和凭据。 */
  const [confirming, setConfirming] = useState<RuleEditPrepared | undefined>(undefined)
  /** 改那一句失败、不再给采纳的建议 id 和不再给应用的方案。 */
  const [blockedSuggestionId, setBlockedSuggestionId] = useState<string | undefined>(undefined)
  const [blockedProposal, setBlockedProposal] = useState<RequestedProposal | undefined>(undefined)
  /** 没记上的两种结果写在卡上的那一句（copy 是原来那一句，带复制）。 */
  const [ruleNotice, setRuleNotice] = useState<{ text: string; copy?: string } | undefined>(undefined)
  /** 发出准备的那一份：失败时按它决定不再给哪一份。 */
  const ruleSource = useRef<RuleSource | undefined>(undefined)
  const ruleEdit = suggestion?.action === 'edit-rule' && suggestion.id !== blockedSuggestionId ? suggestion.ruleEdit : undefined
  const ruleEditFile = proposal !== undefined
    ? (proposal.action === 'edit-rule' ? proposal.ruleEdit?.fileName : undefined)
    : suggestion?.action === 'edit-rule' ? suggestion.ruleEdit?.fileName : undefined
  useEffect(() => { onRuleEditFile(ruleEditFile) }, [ruleEditFile])
  const blockRuleSource = () => {
    const source = ruleSource.current
    if (source?.kind === 'suggestion') setBlockedSuggestionId(source.id)
    if (source?.kind === 'request') setBlockedProposal(source.proposal)
  }
  /** 改那一句的失败写成这张卡上的一句；不是这两条命令或照协议显示时为 undefined。 */
  const ruleFailureOf = (failure: Failure, command: MemoryCommand): Failure | undefined => {
    if (command.cmd !== 'prepare-rule-edit' && command.cmd !== 'apply-rule-edit') return undefined
    const file = ruleSourceFile(ruleSource.current) ?? ''
    const text = (key: LocaleKey, params: Record<string, string> = {}): Failure => ({ kind: 'failed', detail: t(key, { file, ...params }), isLocalized: false })
    if (failure.isCredentialLost === true) return text('pending.ruleEdit.fail.credential')
    switch (failure.code) {
      case 'stale': blockRuleSource(); return text('pending.ruleEdit.fail.stale')
      case 'not-editable':
        blockRuleSource()
        return text('pending.ruleEdit.fail.notEditable', { reason: t(`pending.ruleEdit.block.${failure.notEditable ?? 'source-unavailable'}`) })
      // 改后的这一句不合要求（服务端回参数不合格）
      case 'invalid-args':
        blockRuleSource()
        return text('pending.ruleEdit.fail.notEditable', { reason: t('pending.ruleEdit.block.replacement-invalid') })
      case 'write-failed':
        if (failure.writeFailure === 'changed') blockRuleSource()
        return text('pending.ruleEdit.fail.write', { reason: t(`pending.ruleEdit.write.${failure.writeFailure ?? 'io'}`) })
      case 'lock-unavailable': return text('pending.ruleEdit.fail.lock')
      case 'claimed': return text('pending.ruleEdit.fail.claimed')
      case 'failed': return command.cmd === 'apply-rule-edit' ? text('pending.ruleEdit.fail.noResult') : undefined
      default: return undefined
    }
  }
  const sentCommand = useRef<MemoryCommand | undefined>(undefined)
  const action = useCardAction(session, {
    onOk: (result, command) => {
      if (command.cmd === 'prepare-rule-edit') { setConfirming(result.ruleEditPrepared); return }
      if (command.cmd === 'apply-rule-edit') {
        setConfirming(undefined)
        const done = result.ruleEdit
        if (done?.outcome === 'applied') { onDone({ kind: 'rule-edited', source: done.source, fileName: done.fileName, operationId: done.operationId }); return }
        if (done?.outcome === 'rolled-back') setRuleNotice({ text: t('pending.ruleEdit.rolledBack') })
        if (done?.outcome === 'written-unrecorded') {
          blockRuleSource()
          setRuleNotice({ text: t('pending.ruleEdit.writtenUnrecorded', { file: done.fileName, line: done.beforeLine }), copy: done.beforeLine })
        }
        return
      }
      const proposal = command.cmd === 'apply-proposal' ? command.proposal : undefined
      const rewritten = proposal === undefined ? (command.cmd === 'apply-proposal' ? rewriting : undefined)
        : proposal.action === 'rewrite' ? rewrittenOf(proposal.ops, memory) : undefined
      if (rewritten === undefined) { resolvedTo(onDone, adopted)?.(result, command); return }
      onDone({
        kind: 'plan-rewritten', source: proposal !== undefined ? 'request' : 'suggestion', memory: rewritten,
        ...(result.isPartial === true ? { isPartial: true } : {}), ...(result.decisionId !== undefined ? { decisionId: result.decisionId } : {}),
      })
    },
    // 同横向：条目已在别处处理，手上的方案一并丢掉
    onHandledElsewhere: () => { slot.close(); onRefused() },
    // 同横向：采纳建议、按要求应用回 stale 是建议或方案作废，直接处理的照常写原因；改那一句的失败另写
    onFailed: (failure) => {
      const command = sentCommand.current
      if (command?.cmd === 'apply-rule-edit') setConfirming(undefined)
      const ruleFailure = command === undefined ? undefined : ruleFailureOf(failure, command)
      if (ruleFailure !== undefined) return ruleFailure
      if (failure.code !== 'stale' || sent.current === 'other') return false
      if (sent.current === 'request') { setVoided(n => n + 1); return true }
      if (suggestion === undefined) return false
      setStaleId(suggestion.id)
      return true
    },
  }, isGenerating)
  const run = (command: MemoryCommand) => {
    sent.current = sentKindOf(command)
    sentCommand.current = command
    setRuleNotice(undefined)
    action.run(command)
  }
  const prepareRuleEdit = (source: RuleSource) => {
    ruleSource.current = source
    run(source.kind === 'suggestion'
      ? { cmd: 'prepare-rule-edit', decisionId: item.decisionId, suggestionId: source.id }
      : { cmd: 'prepare-rule-edit', decisionId: item.decisionId, proposal: source.proposal })
  }
  // 确认块开着时这张卡不发别的命令
  const reason = action.unavailable ?? (confirming !== undefined ? t('pending.awaitingConfirm') : undefined) ?? (memory === null ? missingHintOf(item, t) : undefined)
  const isRequesting = canRequest && slot.isOpen
  const blocked = canRequest ? undefined : blockedReasonOf([memory], isModelUnavailable, t, isNoBaseline ? t('pending.suggestion.noBaseline') : undefined)
  const noSuggestion = item.noSuggestion ?? (isStale ? { code: 'not-generated' as const } : undefined)
  const isRowInSuggestion = canRequest && suggestion === undefined && noSuggestion !== undefined
  const giveUp = () => { setModelGoneIn(session.kind === 'ready' ? session.sessionId : undefined); slot.close() }
  const isPurge = (verdict: ResolveVerdict) => verdict === vertical.keepBaseline && memory?.hasSecret === true
  const adopt = () => {
    if (suggestion === undefined) return
    if (suggestion.action === 'edit-rule') prepareRuleEdit({ kind: 'suggestion', id: suggestion.id, fileName: suggestion.ruleEdit?.fileName })
    else run({ cmd: 'apply-proposal', decisionId: item.decisionId, suggestionId: suggestion.id })
  }
  const send = (ask: Asking) => {
    setAsking(undefined)
    if (ask.kind === 'rule') { run({ cmd: 'resolve', decisionId: item.decisionId, verdict: ask.verdict }); return }
    if (suggestion?.id === ask.suggestionId) adopt()
    else setStaleId(ask.suggestionId)
  }

  const adoptNote = rewriting !== undefined ? t('pending.vertical.adoptNoteRewrite')
    : ruleEdit !== undefined ? t('pending.ruleEdit.adoptNote', { file: ruleEdit.fileName })
    : adopted === undefined ? undefined
    : adopted === vertical.keepBaseline ? t(isPurge(adopted) ? 'pending.vertical.adoptNotePurge' : 'pending.vertical.adoptNoteDelete')
      : t('pending.vertical.adoptNoteKeepBoth')
  const sourced = suggestion?.isSourced === true ? t('pending.vertical.sourced') : undefined
  const note = isRequesting ? undefined : sourced === undefined ? adoptNote : adoptNote === undefined ? sourced : t('conflict.twoSentences', { first: sourced, second: adoptNote })
  // 两边都留的处理分成「都保留，不算冲突」和记成例外（同横向）；只有一条记忆，没有「新的替换旧的」
  const direct = [
    [vertical.keepBaseline, t('pending.vertical.delete')],
    [vertical.notConflict, t('pending.conflict.notConflict')],
    [vertical.exception, t('pending.conflict.exception')],
  ] as const
  const hasAdopt = adopted !== undefined || rewriting !== undefined || ruleEdit !== undefined

  let row: ReactNode = null
  if (confirming !== undefined) {
    row = (
      <RuleEditConfirm
        prepared={confirming}
        unavailable={action.unavailable}
        onCancel={() => { setConfirming(undefined) }}
        onConfirm={() => { run({ cmd: 'apply-rule-edit', credentialId: confirming.credentialId }) }}
      />
    )
  } else if (asking !== undefined && isPurge(asking.verdict)) {
    row = (
      <SecretDeleteConfirm
        showTitle={false}
        body={t('pending.vertical.confirmPurge')}
        unavailable={action.unavailable}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking) }}
      />
    )
  } else if (asking !== undefined) {
    const isDelete = asking.verdict === vertical.keepBaseline
    const isException = asking.verdict === vertical.exception
    row = (
      <div className="pm-conflict-actions">
        <SoftDeleteConfirm
          question={t(isDelete ? 'pending.vertical.confirmDelete' : isException ? 'pending.vertical.confirmException' : 'pending.vertical.confirmNotConflict')}
          confirmLabel={t(isDelete ? 'pending.vertical.confirmDeleteLabel' : isException ? 'pending.conflict.exception' : 'pending.conflict.notConflict')}
          onCancel={() => { setAsking(undefined) }}
          onConfirm={() => { send(asking) }}
        />
      </div>
    )
  } else if (!isRequesting && !isGenerating && !isRowInSuggestion) {
    row = (
      <div className="pm-conflict-actions">
        {hasAdopt
          ? (
            <Button variant="primary" unavailable={reason} onClick={() => { if (adopted !== undefined && isPurge(adopted) && suggestion !== undefined) setAsking({ kind: 'adopt', verdict: adopted, suggestionId: suggestion.id }); else adopt() }}>
              {t('pending.conflict.adopt')}
            </Button>
          )
          : null}
        {canRequest
          ? null
          : direct.map(([verdict, label]) => (
            <Button key={verdict} unavailable={reason} onClick={() => { setAsking({ kind: 'rule', verdict }) }}>{label}</Button>
          ))}
        {canRequest ? <Button unavailable={reason} onClick={slot.open}>{t('pending.conflict.request')}</Button> : null}
      </div>
    )
  }
  return (
    <>
      {memory !== null
        ? (
          <SuggestionBlock
            decisionId={item.decisionId} left={memory} suggestion={suggestion}
            noSuggestion={noSuggestion} isGenerating={item.isGeneratingSuggestion === true}
            notice={isStale && (item.noSuggestion === undefined || item.noSuggestion.code === 'not-generated') ? t(canRequest ? 'pending.suggestion.staleVerticalRequest' : 'pending.suggestion.staleVertical') : undefined}
            session={session} onRefused={onRefused}
            canGenerate={canRequest} isModelGone={isModelGone} onUnavailable={giveUp} onBusyChange={setSuggesting}
            blocked={blocked} onRequest={slot.open} isRequesting={isRequesting || asking !== undefined || confirming !== undefined} requestUnavailable={reason}
          />
        )
        : null}
      {note !== undefined ? <AdviceNote label="note">{note}</AdviceNote> : null}
      {ruleNotice !== undefined
        ? (
          <p className="pm-rule-edit-notice" role="status">
            <span>{ruleNotice.text}</span>
            {ruleNotice.copy !== undefined ? <CopyButton text={ruleNotice.copy} label={t('pending.ruleEdit.copyBefore')} /> : null}
          </p>
        )
        : null}
      {/* 有建议而不能交给模型时另起一行写原因（同「重要、等你定」卡）；没有建议时原因在建议块的说明行里 */}
      {suggestion !== undefined && blocked !== undefined ? <AdviceNote label="note">{blocked}</AdviceNote> : null}
      {isRequesting
        ? (
          <ProposalRequest
            decisionId={item.decisionId} left={memory} session={session} candidates={VERTICAL_CANDIDATES}
            unavailable={action.unavailable} isHidden={asking !== undefined || isGenerating || confirming !== undefined} voided={voided}
            discardAsk={slot.isAskingDiscard
              ? <SoftDeleteConfirm question={t('library.edit.discard')} confirmLabel={t('library.edit.discardConfirm')} onCancel={slot.keep} onConfirm={slot.discard} />
              : undefined}
            onClose={slot.close}
            onPick={(verdict) => { setAsking({ kind: 'rule', verdict }) }}
            onApply={(applied) => {
              if (applied.action === 'edit-rule') prepareRuleEdit({ kind: 'request', proposal: applied })
              else run({ cmd: 'apply-proposal', decisionId: item.decisionId, proposal: applied })
            }}
            onRefused={onRefused}
            onDirtyChange={slot.report}
            onUnavailable={giveUp}
            onProposalChange={setProposal}
            applyBlocked={blockedProposal}
          />
        )
        : null}
      {row}
      {action.feedback}
    </>
  )
}

/** 改那一句准备时发出的那一份：建议（带当时的文件名）或方案。 */
type RuleSource = { kind: 'suggestion'; id: string; fileName: string | undefined } | { kind: 'request'; proposal: RequestedProposal }
const ruleSourceFile = (source: RuleSource | undefined) => (source?.kind === 'request' ? source.proposal.ruleEdit?.fileName : source?.fileName)

// —— 提升候选 ——

export function PromoteCard({ item, session, now, typeLabel, onDone, onRefused, promoteTarget }: CardProps<'promote-candidate'> & {
  /** 来自配置 governance.globalPromoteTarget；还没读到为 undefined。 */
  promoteTarget: 'global' | 'agents-md' | undefined
}) {
  const t = useT()
  const action = useCardAction(session, {
    onOk: (_result, command) => {
      if (command.cmd === 'promote') onDone({ kind: 'promoted', target: command.target })
      if (command.cmd === 'keep-local') onDone({ kind: 'kept-local' })
    },
    onHandledElsewhere: onRefused,
  })
  const other = otherProject(item.memory, session)
  const unavailable = action.unavailable ?? (item.memory === null ? t('conflict.missingHint') : undefined)
  const promoteLabel = promoteTarget === 'agents-md' ? t('pending.promote.agentsMd')
    : other !== undefined ? t('pending.promote.globalIn', { name: baseName(other) }) : t('pending.promote.global')
  return (
    <Card marker={<StatusMarker kind="pending" />} title={titleOf(item, t, session)}>
      {item.memory === null
        ? <p className="pm-pending-text">{t('conflict.missing')}</p>
        : <MemoryOf session={session} memory={item.memory} now={now} typeLabel={typeLabel} collapsible />}
      {promoteTarget !== undefined
        ? <AdviceNote>{t(promoteTarget === 'agents-md' ? 'pending.promote.agentsMdNote' : 'pending.promote.globalNote')}</AdviceNote>
        : null}
      <div className="pm-pending-actions">
        <Button unavailable={unavailable} onClick={() => { action.run({ cmd: 'keep-local', decisionId: item.decisionId }) }}>
          {t('pending.promote.keepLocal')}
        </Button>
        <Button
          unavailable={unavailable ?? (promoteTarget === undefined ? t('pending.promote.configLoading') : undefined)}
          onClick={() => { if (promoteTarget !== undefined) action.run({ cmd: 'promote', decisionId: item.decisionId, target: promoteTarget }) }}
        >
          {promoteLabel}
        </Button>
      </div>
      {action.feedback}
    </Card>
  )
}

// —— 超出上限 ——

export function OverflowCard({ item, session, onDone, onRefused, budget, onCleanup }: CardProps<'overflow'> & {
  budget: number | undefined
  /** 「整理记忆 ›」：去全部记忆，作用域是这张卡所在的那个。 */
  onCleanup: (scope: Scope) => void
}) {
  const t = useT()
  const gateway = useGateway()
  const action = useCardAction(session, { onOk: () => { onDone({ kind: 'dismissed' }) }, onHandledElsewhere: onRefused })
  // 建议值：下一档的起点向上取整到百，填了就不会在这一档再提醒
  const suggested = budget === undefined ? '' : String(Math.ceil(relaxedCap(budget, item.tier + 1) / 100) * 100)
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const value = draft ?? suggested
  const parsed = Number(value)
  const invalid = budget === undefined || !/^\d+$/.test(value.trim()) || parsed <= budget
  const [saving, setSaving] = useState(false)
  const save = () => {
    if (invalid) return
    setSaving(true)
    void gateway.setConfig('snapshotTokenBudget', parsed).then((ok) => {
      setSaving(false)
      if (ok) onDone({ kind: 'raised', budget: parsed })
      else action.fail(t('pending.overflow.saveFailed'))
    })
  }
  const over = 25 * item.tier
  const summary = item.mode === 'relax'
    ? budget === undefined ? t('pending.overflow.relaxNoBudget', { over })
      : t('pending.overflow.relax', { over, cap: formatNumber(relaxedCap(budget, item.tier)), budget: formatNumber(budget) })
    : budget === undefined ? t('pending.overflow.strictNoBudget') : t('pending.overflow.strict', { budget: formatNumber(budget) })
  return (
    <Card
      marker={<StatusMarker kind="pending" />}
      title={t('pending.overflow.title')}
      aside={<DismissButton label={t('pending.dismiss')} unavailable={action.unavailable ?? (saving ? t('pending.busy') : undefined)} onClick={() => { action.run({ cmd: 'dismiss-overflow', decisionId: item.decisionId }) }} />}
    >
      <p className="pm-pending-text">{summary}</p>
      <div className="pm-pending-option">
        <label className="pm-pending-option-label">
          {t('pending.overflow.raise')}
          <input
            className="pm-pending-input"
            inputMode="numeric"
            value={value}
            aria-invalid={budget !== undefined && invalid}
            onChange={(event) => { setDraft(event.target.value) }}
          />
        </label>
        <Button
          unavailable={saving ? t('pending.busy')
            : budget === undefined ? t('pending.promote.configLoading')
              : invalid ? t('pending.overflow.invalid', { budget: formatNumber(budget) }) : undefined}
          onClick={save}
        >
          {t('pending.overflow.save')}
        </Button>
      </div>
      <p className="pm-pending-hint">
        {budget !== undefined && invalid && value.trim() !== '' ? t('pending.overflow.invalid', { budget: formatNumber(budget) }) : t('pending.overflow.raiseHint')}
        <button
          type="button"
          className="pm-link"
          onClick={() => { onCleanup(item.workspacePath !== undefined ? { kind: 'workspace', workspacePath: item.workspacePath } : { kind: 'global' }) }}
        >
          {t('pending.overflow.cleanup')}
        </button>
      </p>
      {action.feedback}
    </Card>
  )
}

// —— 读不出的文件 ——

export function UnreadableCard({ item, session }: CardProps<'unreadable-file'>) {
  const t = useT()
  const gateway = useGateway()
  const action = useCardAction(session, {})
  const open = (how: 'open' | 'reveal') => {
    void gateway.openPath(item.filePath, how).then((ok) => { if (!ok) action.fail(t('pending.openFailed')) })
  }
  return (
    <Card marker={<StatusMarker kind="pending" />} title={t('pending.unreadable.title')}>
      <p className="pm-pending-path">{item.relativePath}</p>
      <pre className="pm-pending-error-text">{item.error}</pre>
      <AdviceNote>{t('pending.unreadable.body')}</AdviceNote>
      <div className="pm-pending-actions">
        <Button onClick={() => { open('reveal') }}>{t(isMac() ? 'pending.unreadable.revealMac' : 'pending.unreadable.revealOther')}</Button>
        <Button onClick={() => { open('open') }}>{t('pending.unreadable.open')}</Button>
      </div>
      {action.feedback}
    </Card>
  )
}

// —— 建议整理 ——

type AdviceAction = 'confirm' | 'delete' | 'promote' | 'move' | 'open' | 'modify'

/**
 * 每类建议的标题、动手前的说明和动作行（按 spec 表）。按钮顺序即显示顺序：退一步的幽灵按钮「打开文件」排在最左，
 * 推荐的排在最右。「不再提醒」不在动作行，是标题行右上角的叉（IgnoreButton）。
 * 内容重复这里是只有一条（和指令文件重复）的写法，两条以上见 AdviceGroupCard；放错层这里是项目 → 全局，全局那条见 MISPLACED_TO_PROJECT。
 */
const ADVICE_COPY = {
  expired: { title: 'pending.advice.expired.title', body: 'pending.advice.expired.body', actions: ['open', 'delete'] },
  // 很久没确认不给忽略：它的出路是「仍然有效」或删除
  stale: { title: 'pending.advice.stale.title', body: 'pending.advice.stale.body', actions: ['open', 'delete', 'confirm'] },
  bloat: { title: 'pending.advice.bloat.title', body: 'pending.advice.bloat.body', actions: ['open', 'modify'] },
  redundancy: { title: 'pending.advice.redundancy.title', body: 'pending.advice.redundancy.baselineBody', actions: ['open', 'delete'] },
  orphan: { title: 'pending.advice.orphan.title', body: 'pending.advice.orphan.body', actions: ['open'] },
  // 放错层只回答挪不挪：改写不换作用域
  misplaced: { title: 'pending.advice.misplaced.title', body: 'pending.advice.misplaced.toGlobalBody', actions: ['open', 'promote'] },
  unclear: { title: 'pending.advice.unclear.title', body: 'pending.advice.unclear.body', actions: ['open', 'modify'] },
} as const satisfies Record<AdviceType, { title: LocaleKey; body: LocaleKey; actions: readonly AdviceAction[] }>

/** 问题类型的显示名（卡片标题、不再提醒的列表）。 */
export function adviceTitle(type: AdviceType, t: Translate): string {
  return t(ADVICE_COPY[type].title)
}

/** 放错层里全局那条（该放项目）：「移到项目…」在卡片里选项目，和提升为全局对称。 */
const MISPLACED_TO_PROJECT = { body: 'pending.advice.misplaced.toProjectBody', actions: ['open', 'move'] } as const

/**
 * 标题行右上角的叉「不再提醒」：发 ignore-advice，带这一项的类型和全部记忆（内容重复是整组），每条带卡片上那一份的作用域和卡片版本。
 * 很久没确认的不给：它的出路是「仍然有效」或删除。
 */
function IgnoreButton({ item, action }: { item: Item<'advice'>; action: CardAction }) {
  const t = useT()
  if (item.type === 'stale') return null
  const memories = item.memories.map(m => ({ memoryId: m.id, layer: scopeOfMemory(m), base: baseOf(m) }))
  const command: MemoryCommand = { cmd: 'ignore-advice', type: item.type, memories }
  return <DismissButton label={t('pending.dismiss')} unavailable={action.unavailable} onClick={() => { action.run(command) }} />
}

export { baseOf, draftOf, isEditable }

/** 能让模型改的建议类型（服务端按它给默认要求）。 */
const isModelEditType = (type: AdviceType): type is ModelEditAdviceType => (MODEL_EDIT_ADVICE_TYPES as readonly AdviceType[]).includes(type)

/** 单条修改写入：按点「修改」那一刻的版本核对。 */
const editCommandOf = (memory: MemoryCardData, draft: EditDraft): MemoryCommand =>
  ({ cmd: 'edit-memory', memoryId: memory.id, layer: scopeOfMemory(memory), base: baseOf(memory), ...draft })

/** 改前字数：单条是那一条，合并是两条相加。 */
function charsBefore(memories: readonly MemoryCardData[], command: EditCommand): number {
  const ids = command.cmd === 'edit-memory' ? [command.memoryId] : command.memories.map(m => m.memoryId)
  return memories.filter(m => ids.includes(m.id)).reduce((n, m) => n + m.content.length, 0)
}

/**
 * 建议整理卡：不着色、不带状态标记。删除先原位确认「删除这条？ 删除 · 取消」，再走 forget（进最近删除），含密钥时原位改问彻底删除；
 * 提升为全局按记忆 id 发 promote-memory，结果和提升候选一样可撤销；移到项目在卡片里选好项目再发 move-memory，同样可撤销。
 * 「修改」在卡片里展开两段切换的面板（edit-modes.tsx）：手动改换出编辑框，保存发 edit-memory，同样可撤销；
 * 让模型改展开生成与对照，应用同样发 edit-memory。借来的会话拿不到模型时，面板里写原因、「生成修改」置灰。
 */
export function AdviceCard(props: CardProps<'advice'> & {
  /** 「移到项目…」列出的已知项目，按显示顺序。 */
  projects: readonly string[]
  /** 「移到项目…」默认选中的项目（当前页面的项目）。 */
  defaultProject: string | undefined
}) {
  const { item, session, now, typeLabel, onDone, onRefused, projects, defaultProject } = props
  const t = useT()
  const gateway = useGateway()
  /** 三条以上合并的应用回 stale、not-found 时交回工作区的那几条（同记忆查看的整理所选）。 */
  const onBehind = useRef<((memoryIds: readonly string[]) => void) | undefined>(undefined)
  const action = useCardAction(session, { onHandledElsewhere: onRefused, onFailed: (failure) => {
    const ids = failure.memoryIds
    if (onBehind.current === undefined || (failure.code !== 'stale' && failure.code !== 'not-found') || ids === undefined || ids.length === 0) return false
    onBehind.current(ids)
    return true
  }, onOk: (result, command) => {
    if (command.cmd === 'apply-edits') {
      // 只应用了一部分时只算仍是这次写下的
      const recorded = new Set(result.memoryIds ?? command.ops.map(op => op.memoryId))
      const done = command.ops.filter(op => recorded.has(op.memoryId))
      onDone({ kind: 'tidied', decisionId: result.decisionId, rewrites: done.filter(op => op.kind === 'edit').length, deletes: done.filter(op => op.kind === 'forget').length })
    }
    if (command.cmd === 'confirm') onDone({ kind: 'confirmed' })
    if (command.cmd === 'forget') onDone({ kind: 'deleted', memoryId: command.memoryId, scope: command.layer })
    if (command.cmd === 'hard-delete') onDone({ kind: 'hard-deleted' })
    if (command.cmd === 'promote-memory') onDone({ kind: 'promoted', target: 'global', decisionId: result.decisionId })
    if (command.cmd === 'move-memory') onDone({ kind: 'moved', workspacePath: command.workspacePath, decisionId: result.decisionId, filePath: result.filePath })
    if (command.cmd === 'ignore-advice') onDone({ kind: 'ignored', type: command.type, memoryIds: command.memories.map(m => m.memoryId) })
    if (command.cmd === 'edit-memory' || command.cmd === 'merge-memories') {
      onDone({
        kind: command.cmd === 'edit-memory' ? 'edited' : 'merged',
        decisionId: result.decisionId,
        name: command.name,
        fromChars: charsBefore(item.memories, command),
        toChars: command.content.length,
        filePath: result.filePath,
      })
    }
  } })
  // 点「修改」那一刻的那条记忆：之后视图刷新了（别处改过）也按它预填、按它的版本核对，免得用户照旧版改的稿子冲掉别处的改动
  const [modifying, setModifying] = useState<MemoryCardData>()
  const [isMoving, setMoving] = useState(false)
  const buttonsOf = (memory: MemoryCardData, deleteLabel = t('pending.advice.delete')): Record<AdviceAction, ReactNode> => {
    const scope = scopeOfMemory(memory)
    const open = () => { void gateway.openPath(memory.filePath, 'open').then((ok) => { if (!ok) action.fail(t('pending.openFailed')) }) }
    return {
      confirm: <Button key="confirm" unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'confirm', memoryId: memory.id, layer: scope }) }}>{t('pending.advice.confirm')}</Button>,
      delete: (
        <DeleteWithConfirm
          key="delete"
          onDelete={() => { action.run({ cmd: 'forget', memoryId: memory.id, layer: scope }) }}
          trigger={open => <Button unavailable={action.unavailable} onClick={open}>{deleteLabel}</Button>}
        />
      ),
      promote: <Button key="promote" unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'promote-memory', memoryId: memory.id, layer: scope }) }}>{t('pending.promote.global')}</Button>,
      move: <Button key="move" unavailable={action.unavailable} onClick={() => { setMoving(true) }}>{t('pending.move.move')}</Button>,
      open: <Button key="open" variant="ghost" onClick={open}>{t('pending.advice.open')}</Button>,
      modify: isEditable(memory)
        ? <Button key="modify" unavailable={action.unavailable} onClick={() => { setModifying(memory) }}>{t('pending.modify')}</Button>
        : null,
    }
  }
  if (item.type === 'redundancy' && item.memories.length > 1) {
    return (
      <AdviceGroupCard
        {...props}
        action={action}
        buttonsOf={buttonsOf}
        onApplyMany={(application, behind) => {
          onBehind.current = behind
          const { ops, keep } = application
          action.run({ cmd: 'apply-edits', ops, ...(keep.length > 0 ? { keep } : {}) })
        }}
      />
    )
  }
  const [memory] = item.memories
  const copy = item.type === 'misplaced' && memory.scope === 'global' ? { ...ADVICE_COPY.misplaced, ...MISPLACED_TO_PROJECT } : ADVICE_COPY[item.type]
  const buttons = buttonsOf(memory)
  const modelType = isModelEditType(item.type) ? item.type : undefined
  return (
    <Card title={t(copy.title)} aside={item.type === 'stale' || isMoving || modifying !== undefined ? undefined : <IgnoreButton item={item} action={action} />}>
      {isMoving
        ? (
          <>
            <div className="pm-pending-advice-memories"><MemoryOf session={session} memory={memory} now={now} typeLabel={typeLabel} /></div>
            <MovePanel
              projects={projects}
              initial={defaultProject}
              unavailable={action.unavailable}
              onCancel={() => { setMoving(false) }}
              onMove={(workspacePath) => { action.run({ cmd: 'move-memory', memoryId: memory.id, workspacePath }) }}
            />
          </>
        )
        : modifying !== undefined && modelType !== undefined
          ? (
            <EditModes
              onClose={() => { setModifying(undefined) }}
              model={report => (
                <>
                  <div className="pm-pending-advice-memories"><MemoryOf session={session} memory={modifying} now={now} typeLabel={typeLabel} /></div>
                  <ModelEditPanel
                    memories={[modifying]}
                    adviceType={modelType}
                    typeTitle={t(copy.title)}
                    base={draftOf(modifying)}
                    session={session}
                    unavailable={action.unavailable}
                    onClose={() => { setModifying(undefined) }}
                    onApply={(draft) => { action.run(editCommandOf(modifying, draft)) }}
                    onStateChange={report}
                  />
                </>
              )}
              manual={report => (
                <EditPanel
                  initial={draftOf(modifying)}
                  original={{ content: modifying.content, summary: modifying.summary, chars: modifying.content.length }}
                  isMerge={false}
                  unavailable={action.unavailable}
                  onCancel={() => { setModifying(undefined) }}
                  onSave={(draft) => { action.run(editCommandOf(modifying, draft)) }}
                  onStateChange={report}
                />
              )}
            />
          )
          : (
            <>
              <div className="pm-pending-advice-memories">{item.memories.map(m => <MemoryOf key={m.id} session={session} memory={m} now={now} typeLabel={typeLabel} />)}</div>
              <AdviceNote>{t(copy.body, { date: formatDay(memory.lastConfirmedAt, now, t) })}</AdviceNote>
              <div className="pm-pending-actions">{copy.actions.map(a => buttons[a])}</div>
            </>
          )}
      {action.feedback}
    </Card>
  )
}

/** 手动合并的预填：保留的那条（mergeKeeperIndex）正文在前、空行接另一条，名称和摘要取保留那条，标签取并集。 */
type Pair = readonly [MemoryCardData, MemoryCardData]

function mergeDraft(pair: Pair): { draft: EditDraft; chars: number } {
  const kept = pair[mergeKeeperIndex(pair)]
  const other = pair[1 - mergeKeeperIndex(pair)]!
  return {
    draft: { content: `${kept.content}\n\n${other.content}`, name: kept.name, summary: kept.summary, tags: [...new Set([...kept.tags, ...other.tags])] },
    chars: kept.content.length + other.content.length,
  }
}

/**
 * 三条以上内容重复时能交给「合并」的那几条：同整理所选的限制（同一作用域、不超过 MAX_BATCH_EDIT 条，按整组算），
 * 含密钥、读不到版本的不发给模型；剩下不到两条为 undefined。
 */
function mergeManyOf(memories: readonly MemoryCardData[]): MemoryCardData[] | undefined {
  const [first, ...rest] = memories.map(scopeOfMemory)
  if (memories.length > MAX_BATCH_EDIT || first === undefined || !rest.every(s => s !== undefined && sameScope(s, first))) return undefined
  const editable = memories.filter(isEditable)
  return editable.length >= 2 ? editable : undefined
}

/**
 * 互相重复的几条记忆一张卡：每条各自一栏，带自己的删除和打开文件。两条时左右并排，写「删除左边 / 删除右边」，
 * 两条都能改时再给「合并」（两段切换：让模型合并 | 手动合并）：合成保留的那条，另一条进最近删除。
 * 三条以上能合并时（mergeManyOf）「合并」在卡片里展开整理所选的三步（写要求 / 看计划 / 对照应用），要求预填「合成一条，各自独有的信息都留下」，
 * 应用发 apply-edits，结果卡写改写、删除几条，撤销同整理所选的撤销全部。
 */
function AdviceGroupCard({ item, session, now, typeLabel, action, buttonsOf, onApplyMany }: CardProps<'advice'> & {
  action: CardAction
  buttonsOf: (memory: MemoryCardData, deleteLabel?: string) => Record<AdviceAction, ReactNode>
  onApplyMany: (application: BatchApplication, onBehind: (memoryIds: readonly string[]) => void) => void
}) {
  const t = useT()
  const isPair = item.memories.length === 2
  const pair = isPair && item.memories.every(isEditable) ? [item.memories[0]!, item.memories[1]!] as const : undefined
  const many = isPair ? undefined : mergeManyOf(item.memories)
  // 点「合并」那一刻能合并的几条：之后视图刷新了也按它们的版本核对（同整理所选的卡片快照）
  const [mergingMany, setMergingMany] = useState<readonly MemoryCardData[]>()
  // 点「合并」那一刻的两条：之后视图刷新了也按它们预填、按它们的版本核对（同单条的修改）
  const [merging, setMerging] = useState<Pair>()
  if (mergingMany !== undefined) {
    return (
      <Card title={t('pending.advice.redundancy.title')}>
        <MergeMany
          memories={mergingMany}
          latest={item.memories}
          session={session}
          onBack={() => { setMergingMany(undefined) }}
          onApply={onApplyMany}
          applyUnavailable={action.unavailable}
          applyFeedback={action.feedback}
        />
      </Card>
    )
  }
  const merge = merging === undefined ? undefined : mergeDraft(merging)
  const mergeWith = (both: Pair, draft: EditDraft) => {
    const memories = both.map(m => ({ memoryId: m.id, layer: scopeOfMemory(m), base: baseOf(m) }))
    action.run({ cmd: 'merge-memories', memories: [memories[0]!, memories[1]!], ...draft })
  }
  const sides = [
    { label: 'pending.advice.redundancy.left', delete: 'pending.advice.redundancy.deleteLeft' },
    { label: 'pending.advice.redundancy.right', delete: 'pending.advice.redundancy.deleteRight' },
  ] as const
  return (
    <Card title={t('pending.advice.redundancy.title')} aside={merging !== undefined ? undefined : <IgnoreButton item={item} action={action} />}>
      <div className="pm-pending-advice-memories pm-pending-advice-group">
        {item.memories.map((m, i) => {
          const side = isPair ? sides[i] : undefined
          const buttons = buttonsOf(m, side === undefined ? undefined : t(side.delete))
          return (
            <section key={m.id} className="pm-pending-advice-side" aria-label={side === undefined ? m.name : t(side.label)}>
              <MemoryOf session={session} memory={m} now={now} typeLabel={typeLabel} />
              {merging !== undefined ? null : <div className="pm-pending-actions">{buttons.open}{buttons.delete}</div>}
            </section>
          )
        })}
      </div>
      {merging !== undefined && merge !== undefined
        ? (
          <EditModes
            isMerge
            onClose={() => { setMerging(undefined) }}
            model={report => (
              <ModelEditPanel
                memories={merging}
                adviceType="redundancy"
                typeTitle={t('pending.advice.redundancy.title')}
                base={merge.draft}
                keeper={mergeKeeperIndex(merging)}
                session={session}
                unavailable={action.unavailable}
                onClose={() => { setMerging(undefined) }}
                onApply={(draft) => { mergeWith(merging, draft) }}
                onStateChange={report}
              />
            )}
            manual={report => (
              <EditPanel
                initial={merge.draft}
                original={{ content: merge.draft.content, summary: merge.draft.summary, chars: merge.chars }}
                isMerge
                unavailable={action.unavailable}
                onCancel={() => { setMerging(undefined) }}
                onSave={(draft) => { mergeWith(merging, draft) }}
                onStateChange={report}
              />
            )}
          />
        )
          : (
            <>
              <AdviceNote>
                {t(isPair ? 'pending.advice.redundancy.body' : many !== undefined ? 'pending.advice.redundancy.manyBody' : 'pending.advice.redundancy.manyBodyNoMerge')}
              </AdviceNote>
              {pair !== undefined || many !== undefined
                ? (
                  <div className="pm-pending-actions">
                    <Button unavailable={action.unavailable} onClick={() => { if (pair !== undefined) setMerging(pair); else setMergingMany(many) }}>{t('pending.merge')}</Button>
                  </div>
                )
                : null}
            </>
          )}
      {action.feedback}
    </Card>
  )
}

/** 三条以上的「合并」：整理所选的工作区放进卡片，要求预填；收起时焦点回到「合并」。 */
function MergeMany({ memories, latest, session, onBack, onApply, applyUnavailable, applyFeedback }: {
  memories: readonly MemoryCardData[]
  latest: readonly MemoryCardData[]
  session: BorrowedSession
  onBack: () => void
  onApply: (application: BatchApplication, onBehind: (memoryIds: readonly string[]) => void) => void
  applyUnavailable: string | undefined
  applyFeedback: ReactNode
}) {
  const t = useT()
  const root = useRef<HTMLDivElement>(null)
  useReturnFocus(root)
  const [items] = useState(() => toBatchItems(memories))
  return (
    <div ref={root}>
      <BatchEdit
        items={items}
        latest={latest}
        session={session}
        initialRequest={t('pending.mergeMany.request')}
        titleOf={n => t('pending.mergeMany.title', { n })}
        backLabel={t('pending.mergeMany.back')}
        onBack={onBack}
        onApply={(application, _picked, behind) => { onApply(application, behind) }}
        applyUnavailable={applyUnavailable}
        applyFeedback={applyFeedback}
      />
    </div>
  )
}

// —— 结果卡：刚处理完留在原位，能撤销的带「撤销」 ——

/** memories：结果卡上显示的记忆，内容重复的一组忽略后整组都显示。 */
interface ResultCopy { memory?: MemoryCardData | null; memories?: readonly MemoryCardData[]; chip: string; body: string; undoable: boolean }

/** 结果卡的来由：按模型建议、按你的要求、你直接选的。 */
const byKeyOf = (source: ProposalSource | undefined): LocaleKey => (source === 'suggestion' ? 'pending.result.bySuggestion' : source === 'request' ? 'pending.result.byRequest' : 'pending.result.byChoice')

function resultCopy(item: PendingItem, outcome: Outcome, t: Translate): ResultCopy {
  if (outcome.kind === 'resolved' && item.kind === 'important-pending') return heldResultCopy(item, outcome, t)
  if (outcome.kind === 'resolved' && item.kind === 'conflict-horizontal') {
    // 来由（按模型建议 / 你直接选的）在前，去向在后
    const by = (second: string) => t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second })
    // 结果里用名称指代两条：卡片换成结果后只剩留下的那条，被删的那条已不在眼前
    const deleted = (name: string) => by(outcome.isHardDeleted ? t('conflict.purgedSide', { name }) : t('pending.result.deletedName', { name }))
    const [a, b] = [nameOf(item.left, 'A'), nameOf(item.right, 'B')]
    if (outcome.verdict === 'as-versions') {
      const versions = versionsOf(item.left, item.right, outcome.current)
      return { memory: versions?.current, chip: t('pending.result.asVersions'), body: by(versions === undefined ? t('pending.versions.hint') : t('pending.result.asVersionsBody', versions.names)), undoable: true }
    }
    if (outcome.verdict === 'not-conflict' || outcome.verdict === 'exception') return keptPairCopy(outcome, by, t, 'pending.result.keptPairBody')
    if (outcome.verdict === 'keep-left') return { memory: item.left, chip: t('pending.result.kept', { name: a }), body: deleted(b), undoable: outcome.isHardDeleted !== true }
    if (outcome.verdict === 'keep-right') return { memory: item.right, chip: t('pending.result.kept', { name: b }), body: deleted(a), undoable: outcome.isHardDeleted !== true }
    if (outcome.isUnrecorded) return { chip: t('pending.result.keptBoth'), body: by(t('pending.result.unrecordedBody')), undoable: false }
    return { chip: t('pending.result.keptBoth'), body: by(t('pending.result.keptBothBody')), undoable: true }
  }
  if (outcome.kind === 'resolved' && item.kind === 'conflict-vertical') {
    // 采纳建议、按要求应用的，来由在前（同横向）；直接选的照旧只写去向
    const by = (second: string) => (outcome.source === undefined ? second : t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second }))
    if (outcome.verdict === CONFLICT_ACTION_VERDICTS.vertical.keepBaseline) {
      return outcome.isHardDeleted
        ? { chip: t('pending.result.followedBaseline'), body: by(t('conflict.purgedMemory')), undoable: false }
        : { chip: t('pending.result.followedBaseline'), body: by(t('pending.result.followedBaselineBody')), undoable: true }
    }
    if (outcome.verdict === 'not-conflict' || outcome.verdict === 'exception') return keptPairCopy(outcome, by, t, 'pending.result.keptWithBaselineBody')
    return { memory: item.memory, chip: t('pending.result.keptMemory'), body: by(t(outcome.isUnrecorded ? 'pending.result.unrecordedBody' : 'pending.result.keptMemoryBody')), undoable: outcome.isUnrecorded !== true }
  }
  const finding = findingResultCopy(item, outcome, t)
  if (finding !== undefined) return finding
  const memory = 'memory' in item ? item.memory : item.kind === 'advice' ? item.memories[0] : undefined
  switch (outcome.kind) {
    case 'promoted':
      // 写进 AGENTS.md 没有执行器能撤回那一行，服务端直接移出账本
      return outcome.target === 'global'
        ? { memory, chip: t('pending.result.promoted'), body: t('pending.result.promotedBody'), undoable: true }
        : { chip: t('pending.result.wroteAgentsMd'), body: t('pending.result.wroteAgentsMdBody'), undoable: false }
    case 'moved': {
      // 记忆卡按移过去之后的样子写作用域
      const moved = memory && { ...memory, scope: 'workspace' as const, workspacePath: outcome.workspacePath, filePath: outcome.filePath ?? memory.filePath }
      return { memory: moved, chip: t('pending.result.moved', { name: baseName(outcome.workspacePath) }), body: t('pending.result.movedBody'), undoable: true }
    }
    case 'kept-local': return { memory, chip: t('pending.result.keptLocal'), body: t('pending.result.keptLocalBody'), undoable: true }
    case 'hard-deleted': return { chip: t('pending.secret.deleted'), body: t('pending.secret.deletedBody'), undoable: false }
    case 'dismissed': return { chip: t('pending.result.dismissed'), body: t('pending.result.dismissedBody'), undoable: true }
    case 'raised': return { chip: t('pending.result.raised', { budget: formatNumber(outcome.budget) }), body: t('pending.overflow.raiseHint'), undoable: false }
    case 'confirmed': return { memory, chip: t('pending.result.confirmed'), body: t('pending.result.confirmedBody'), undoable: false }
    case 'deleted': {
      // 写明删的是哪一条：内容重复的一对删了一边，标题看不出是哪条
      const name = item.kind === 'advice' ? item.memories.find(m => m.id === outcome.memoryId)?.name : undefined
      return { chip: t('pending.result.deleted'), body: name === undefined ? t('pending.result.deletedBody') : t('pending.result.deletedNamedBody', { name }), undoable: true }
    }
    case 'ignored': {
      const ignored = item.kind === 'advice' && item.memories.length > 1 ? { memories: item.memories } : { memory }
      return { ...ignored, chip: t('pending.result.ignored'), body: t('pending.result.ignoredBody'), undoable: true }
    }
    case 'tidied':
      return {
        chip: t('pending.result.merged'), undoable: outcome.decisionId !== undefined,
        body: outcome.deletes > 0 ? t('pending.result.tidiedBody', { rewrites: outcome.rewrites, deletes: outcome.deletes }) : t('pending.result.tidiedBodyNoDelete', { rewrites: outcome.rewrites }),
      }
    case 'plan-merged':
      // 只完成了一部分：按实际留下的改动写；不是最常见的两种时不猜哪条成了，请用户看列表。
      // 保留方停在融合稿的，磁盘上已是融合后的名称，用它；其余用融合前的
      if (outcome.partial !== undefined) {
        const key = outcome.partial === 'kept' ? 'pending.result.mergePartialKept' : outcome.partial === 'changed' ? 'pending.result.mergePartialChanged'
          : outcome.decisionId !== undefined ? 'pending.result.mergePartialOtherUndoable' : 'pending.result.mergePartialOther'
        const keep = outcome.partial === 'kept' ? outcome.keeper.name : outcome.keep
        return { chip: t('pending.result.partial'), body: t(key, { keep, drop: outcome.drop }), undoable: outcome.decisionId !== undefined }
      }
      return {
        memory: outcome.keeper, chip: t('pending.result.mergedOne'), undoable: true,
        body: t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second: t('pending.result.deletedName', { name: outcome.drop }) }),
      }
    case 'plan-rewritten':
      // 没有做完：不猜改写停在哪一版，请用户看列表；有可撤销的那一笔才给撤销
      if (outcome.isPartial === true) {
        return { chip: t('pending.result.partial'), body: t(outcome.decisionId !== undefined ? 'pending.result.rewritePartialUndoable' : 'pending.result.rewritePartial'), undoable: outcome.decisionId !== undefined }
      }
      return {
        memory: outcome.memory, chip: t('pending.result.rewritten'), undoable: true,
        body: t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second: t('pending.result.rewrittenBody') }),
      }
    case 'kept-default': return { memory, chip: t('pending.globalDefault.kept'), body: t('pending.globalDefault.keptBody'), undoable: true }
    case 'rule-edited':
      return {
        memory, chip: t('pending.result.ruleEdited', { file: outcome.fileName }), undoable: true,
        body: t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second: t('pending.result.ruleEditedBody', { file: outcome.fileName }) }),
      }
    case 'resolved': throw new Error(`resolved outcome on ${item.kind}`)
    case 'edited': case 'merged': throw new Error(`${outcome.kind} outcome renders as EditedRow`)
  }
}

/**
 * 「重要、等你定」处理后的结果：采纳、忽略各有一句；其余裁决按原来是哪种发现，沿用横向冲突、漏记的变化的写法。
 * 彻底删除了、结论没记下时不给撤销。
 */
function heldResultCopy(item: Item<'important-pending'>, outcome: Extract<Outcome, { kind: 'resolved' }>, t: Translate): ResultCopy {
  const { decisionId, firstSeenAt, summary, left, right, proposal } = item
  if (outcome.verdict === 'adopt') {
    const versions = proposal?.change === 'state-change' ? versionsOf(left, right, proposal.newerId) : undefined
    // 纠错按方案改写后的样子显示（只换方案里出现的几项）
    const { targetId, ...fields } = proposal?.draft ?? { targetId: undefined }
    const target = [left, right].find(m => m !== null && m.id === targetId) ?? undefined
    const rewritten = target === undefined ? undefined : { ...target, ...fields }
    return {
      memory: versions?.current ?? rewritten, chip: t('pending.held.adopted'), undoable: true,
      body: versions !== undefined ? t('pending.result.asVersionsBody', versions.names) : t('pending.held.adoptedBody'),
    }
  }
  if (outcome.verdict === 'dismiss') return { chip: t('pending.held.dismissed'), body: t('pending.finding.dismissedBody'), undoable: outcome.isUnrecorded !== true }
  const as: PendingItem = item.fromKind === 'conflict'
    ? { kind: 'conflict-horizontal', level: PENDING_LEVEL_OF_KIND['conflict-horizontal'], decisionId, firstSeenAt, summary, left, right }
    : { kind: 'missed-change', level: PENDING_LEVEL_OF_KIND['missed-change'], decisionId, firstSeenAt, summary, left, right }
  const copy = resultCopy(as, outcome, t)
  return { ...copy, undoable: copy.undoable && outcome.isHardDeleted !== true && outcome.isUnrecorded !== true }
}

/** 冲突裁成「都保留，不算冲突」、记成例外：两边都留（kept 是横向的两条、垂直的记忆和指令文件那句）；结论没记下时不给撤销。 */
function keptPairCopy(outcome: Extract<Outcome, { kind: 'resolved' }>, by: (second: string) => string, t: Translate, kept: LocaleKey): ResultCopy {
  const chip = t(outcome.verdict === 'not-conflict' ? 'pending.result.notConflict' : 'pending.result.exception')
  return outcome.isUnrecorded
    ? { chip, body: by(t('pending.result.unrecordedBody')), undoable: false }
    : { chip, body: by(t(kept)), undoable: true }
}

/** 「新的替换旧的」留作当前的那条和另一条（名称）；current 不在这一对里、或有一条已经读不到时为 undefined。 */
function versionsOf(left: MemoryCardData | null, right: MemoryCardData | null, current: string | undefined) {
  const kept = [left, right].find(m => m !== null && m.id === current) ?? undefined
  const old = kept === left ? right : left
  return kept === undefined || old === null ? undefined : { current: kept, names: { current: kept.name, old: old.name } }
}

/** 体检的四种新发现处理后的结果；不是这四种时为 undefined。 */
function findingResultCopy(item: PendingItem, outcome: Outcome, t: Translate): ResultCopy | undefined {
  const dismissed = (chip: string): ResultCopy => ({ chip, body: t('pending.finding.dismissedBody'), undoable: true })
  if (outcome.kind === 'resolved') {
    switch (item.kind) {
      case 'missed-change':
        if (outcome.verdict === 'as-versions') {
          const versions = versionsOf(item.left, item.right, outcome.current)
          return { memory: versions?.current, chip: t('pending.result.asVersions'), body: versions === undefined ? t('pending.versions.hint') : t('pending.result.asVersionsBody', versions.names), undoable: true }
        }
        if (outcome.verdict === 'not-conflict') return { chip: t('pending.result.notConflict'), body: t('pending.result.keptPairBody'), undoable: true }
        return dismissed(t('pending.result.ignored'))
      case 'exception': return item.baselineRef !== undefined
        ? { chip: t('pending.result.ignored'), body: t('pending.finding.dismissedBodyBaseline'), undoable: true }
        : dismissed(t('pending.result.ignored'))
      case 'cross-duplicate': return dismissed(t('pending.crossDup.keep'))
      case 'premise-changed': return { memory: item.decision, chip: t('pending.result.reviewed'), body: t('pending.result.reviewedBody'), undoable: true }
      default: return undefined
    }
  }
  if (outcome.kind === 'promoted' && item.kind === 'cross-duplicate') {
    return { memory: item.memories.find(m => m?.id === outcome.memoryId), chip: t('pending.result.promoted'), body: t('pending.result.promotedBody'), undoable: true }
  }
  return undefined
}

/** 「几个项目另有规定」卡的「保留」和它的撤销回 stale：卡或这条全局记忆刚变过，换成这张卡自己的说法。 */
export function keepStaleAs(failure: Failure): boolean | Failure {
  return failure.code === 'stale' ? { kind: 'failed', code: 'stale', detail: 'pending.globalDefault.stale', isLocalized: true } : false
}

export function ResultCard({ item, outcome, session, now, typeLabel, onUndone, onRefused }: {
  item: PendingItem
  outcome: Outcome
  session: BorrowedSession
  now: number
  typeLabel: (type: string) => string
  onUndone: () => void
  onRefused: () => void
}) {
  const t = useT()
  /** 撤销改那一句时那一句已改回、条目没能回到未决：卡上写明，不再给撤销。 */
  const [isRevertedUnrecorded, setRevertedUnrecorded] = useState(false)
  const action = useCardAction(session, {
    onOk: (result) => {
      if (result.ruleEdit?.outcome === 'reverted-unrecorded') { setRevertedUnrecorded(true); return }
      onUndone()
    },
    onHandledElsewhere: onRefused,
    ...(outcome.kind === 'kept-default' ? { onFailed: keepStaleAs } : {}),
  })
  if (outcome.kind === 'edited' || outcome.kind === 'merged') return <EditedRow item={item} outcome={outcome} action={action} />
  const resolved = resultCopy(item, outcome, t)
  const copy = isRevertedUnrecorded ? { ...resolved, body: t('pending.ruleEdit.revertedUnrecorded'), undoable: false } : resolved
  // 融合只完成一部分时可撤的是另记的那一笔，不是冲突条目；跨项目重复按记忆提升时撤的是提升那一笔
  const undoId = outcome.kind === 'plan-merged' || outcome.kind === 'plan-rewritten' ? outcome.decisionId
    : outcome.kind === 'promoted' && outcome.decisionId !== undefined ? outcome.decisionId
      : 'decisionId' in item ? item.decisionId : outcome.kind === 'moved' || outcome.kind === 'tidied' ? outcome.decisionId : undefined
  // 忽略不进账本，撤销就是取消忽略；删除进了最近删除，撤销就是恢复那一份；其余撤销按账本条目
  const undo: MemoryCommand | undefined = !copy.undoable ? undefined
    : outcome.kind === 'ignored' ? { cmd: 'unignore-advice', type: outcome.type, memoryIds: outcome.memoryIds }
    : outcome.kind === 'deleted' ? { cmd: 'restore', memoryId: outcome.memoryId, layer: outcome.scope }
    : outcome.kind === 'rule-edited' && undoId !== undefined ? { cmd: 'undo', decisionId: undoId, operationId: outcome.operationId }
    : outcome.kind === 'kept-default' && undoId !== undefined ? { cmd: 'undo', decisionId: undoId, keepId: outcome.keepId }
    : undoId !== undefined ? { cmd: 'undo', decisionId: undoId } : undefined
  return (
    <Card marker={item.level === 'advice' ? undefined : <StatusMarker kind="done" />} title={titleOf(item, t, session)} focusable isResult>
      {copy.memory ? <MemoryOf session={session} memory={copy.memory} now={now} typeLabel={typeLabel} collapsible /> : null}
      {copy.memories !== undefined
        ? <div className="pm-pending-advice-group">{copy.memories.map(m => <MemoryOf key={m.id} session={session} memory={m} now={now} typeLabel={typeLabel} collapsible />)}</div>
        : null}
      <ResultLine
        chip={copy.chip}
        undo={undo !== undefined
          ? (
            <Button variant="ghost" unavailable={action.unavailable} onClick={() => { action.run(undo) }}>
              {t('pending.undo')}
            </Button>
          )
          : undefined}
      >
        {copy.body}
      </ResultLine>
      {action.feedback}
    </Card>
  )
}

/** 修改、合并的结果收成一行：结果 · 名称 · 字数变化，带撤销和打开文件（打开的是写完后的那个文件）。 */
function EditedRow({ item, outcome, action }: {
  item: PendingItem
  outcome: Extract<Outcome, { kind: 'edited' | 'merged' }>
  action: CardAction
}) {
  const t = useT()
  const gateway = useGateway()
  const filePath = outcome.filePath ?? (item.kind === 'advice' ? item.memories[0]?.filePath : undefined)
  const open = () => {
    if (filePath !== undefined) void gateway.openPath(filePath, 'open').then((ok) => { if (!ok) action.fail(t('pending.openFailed')) })
  }
  const undoId = outcome.decisionId
  return (
    <article className="pm-pending-item pm-pending-item--result" tabIndex={-1}>
      <div className="pm-pending-done">
        <Chip variant="result">{t(outcome.kind === 'edited' ? 'pending.result.edited' : 'pending.result.merged')}</Chip>
        <span className="pm-pending-done-text">
          {`${outcome.name} · ${t('pending.edit.count', { from: formatNumber(outcome.fromChars), to: formatNumber(outcome.toChars) })}`}
        </span>
        {undoId !== undefined
          ? (
            <Button variant="ghost" unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'undo', decisionId: undoId }) }}>
              {t('pending.undo')}
            </Button>
          )
          : null}
        {filePath !== undefined ? <Button onClick={open}>{t('pending.advice.open')}</Button> : null}
      </div>
      {action.feedback}
    </article>
  )
}
