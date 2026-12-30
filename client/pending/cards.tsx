/**
 * 待处理的各类卡与处理后留在原位的结果卡。每张卡动手前写清后果；动作经 useCardAction（命令往返模块）发命令，
 * 成功后把结果（Outcome）交给列表，由列表在原位换成结果卡。
 */
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  BLOAT_LIMIT_CHARS, CONFLICT_ACTION_VERDICTS, conflictDirectVerdicts, conflictModelActions, isDreamsScope, isGlobalProjectPair, MAX_BATCH_EDIT, MODEL_EDIT_ADVICE_TYPES, mergeKeeperIndex, PENDING_LEVEL_OF_KIND, pendingItemScopes, sameScope, relaxedCap, scopeOfMemory, verdictOfAction,
  type AdviceType, type IgnorableAdviceType, type MemoryCard as MemoryCardData, type MemoryCommand, type ModelEditAdviceType, type PendingItem, type ProposalOp, type ProposalSource,
  type RequestedProposal, type ResolveVerdict, type RevisedDraft, type Scope, type SourceCheck,
} from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { belongsTo } from '../session-pick.ts'
import { formatCalendarDay, formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import { projectLabel } from '../project-name.tsx'
import type { LocaleKey } from '../locales.ts'
import type { Intent } from '../library/intents.ts'
import { isMac } from '../path.ts'
import { AdviceNote } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { ConflictRuling, VerticalConflictRuling } from '../ui/ConflictRuling.tsx'
import { DismissButton } from '../ui/DismissButton.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { StatusMarker, TIER_MARKER, TierLevel } from '../ui/StatusMarker.tsx'
import { CommandFeedback, SecretDeleteConfirm, SoftDeleteConfirm } from '../command/confirm.tsx'
import type { EditCommand, Failure } from '../command/protocol.ts'
import { useCommandRunner, type RunHandlers } from '../command/useCommandRunner.ts'
import { EditPanel, type EditDraft } from './edit.tsx'
import { BatchEdit, toBatchItems, type BatchApplication } from '../library/batch-edit.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { Dialog } from '../ui/controls.tsx'
import { baseOf, canHandToModel, draftOf, isEditable } from './card-edit.ts'
import type { TodoItem } from './items.ts'
import { ModelEditPanel } from './model-edit.tsx'
import { MovePanel } from './move.tsx'
import { conflictRequestsOf, DIRECT_LABEL, ProposalRequest, useRequestSlot, verdictOption, type DirectVerdict } from './proposal.tsx'
import { ChoicePanel } from './choice.tsx'
import { BatchSuggesting, SuggestionBlock } from './suggestion.tsx'
import { ActionRow, askOf, BatchRequestPanel, COMMON_REQUESTS, openBaseline, openMemory, OptionsPanel, PairBox, PlanBlock, requestsBesideSuggestion, SingleBox, useDaysText, type Option } from './unified.tsx'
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
  /** 读不出的文件「暂不处理」：报错不变就不再出卡，没有撤销。 */
  | { kind: 'held' }
  /** 密钥「这是误报」：四处不变就不再按密钥提醒，没有撤销。 */
  | { kind: 'misreported' }
  | { kind: 'dismissed' }
  | { kind: 'raised'; budget: number }
  | { kind: 'confirmed' }
  /** 软删进了最近删除：撤销发 restore，带删的那一份。 */
  | { kind: 'deleted'; memoryId: string; scope: Scope | undefined }
  /** 建议整理的忽略：撤销发 unignore-advice，带同样的类型和记忆 id。 */
  | { kind: 'ignored'; type: IgnorableAdviceType; memoryIds: string[] }
  /** 改写一条、合并两条：结果行写名称和字数变化；filePath 是写完后的文件（改了名称文件名会跟着变）。 */
  | { kind: 'edited' | 'merged'; decisionId?: string; name: string; fromChars: number; toChars: number; filePath?: string }
  /**
   * 三条以上内容重复的「合并」、漏记的变化写了要求（整理所选的三步）：改写、删除了几条；decisionId 是撤销用的账本条目（撤销全部）。
   * partial：只应用了一部分，kept 是退回时写盘出错、仍是这次改的样子的（可撤销），changed 是退回前被别处改过的（不可撤销），都是名称。
   */
  | { kind: 'tidied'; decisionId?: string; rewrites: number; deletes: number; partial?: { kept: string[]; changed: string[] } }
  /** 「几个项目另有规定」卡上的「保留」：撤销带这次保留的身份（keepId）。 */
  | { kind: 'kept-default'; keepId: string }
  /**
   * 记忆梦境的稿采纳了：receiptOp 是撤销这一笔用的回执，memoryId 是写下的那条（「去修改 ›」跳过去），
   * revised 是从「其他处理」应用时带的改后稿（结果里按它画）。
   */
  | { kind: 'draft-adopted'; receiptOp?: string; memoryId?: string; revised?: RevisedDraft }
  /** 记忆梦境的稿忽略了：没有撤销。 */
  | { kind: 'draft-dismissed' }
  /** 工作区换用了以前留下的记忆：没有撤销。 */
  | { kind: 'switched'; projectKey: string }

/** 只完成了一部分的结果：融合、改写、整理所选各自的部分完成标记。 */
export function isPartialOutcome(outcome: Outcome): boolean {
  switch (outcome.kind) {
    case 'plan-merged': case 'tidied': return outcome.partial !== undefined
    case 'plan-rewritten': return outcome.isPartial === true
    default: return false
  }
}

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
 * 这张卡有命令在途（列表按行给出）：冲突卡卡头的叉和卡底的动作块各用一个命令往返，一边在途时另一边也不可点，
 * 和别的卡上所有按钮共用一个往返时一样。
 */
export const ItemBusy = createContext(false)

/**
 * isPaused：这张卡此刻整张不发命令（冲突卡正在生成建议）。命令一律不发；等确认的（跨项目「继续处理」等）收起，
 * 恢复后不自己回来；反馈不画。
 */
export function useCardAction(session: BorrowedSession, handlers: RunHandlers, isPaused = false): CardAction {
  const t = useT()
  const runner = useCommandRunner(session)
  const isItemBusy = useContext(ItemBusy)
  const latest = useRef(runner)
  latest.current = runner
  useEffect(() => {
    if (isPaused) latest.current.cancel(CARD)
  }, [isPaused])
  return {
    run(command) { if (!isPaused) runner.run(CARD, command, handlers) },
    unavailable: runner.unavailable(CARD) ?? (isItemBusy ? t('pending.busy') : undefined),
    fail(detail) { runner.fail(CARD, detail) },
    feedback: isPaused ? null : <CommandFeedback runner={runner} id={CARD} />,
  }
}

/** 整理所选应用回来后的结果：只算仍是这次写下的；只应用了一部分时按名称列出停在哪（同记忆查看的整理所选）。 */
export function tidiedOf(
  result: { decisionId?: string | undefined; memoryIds?: readonly string[] | undefined; isPartial?: true | undefined; unrecordedIds?: readonly string[] | undefined },
  ops: ReadonlyArray<{ kind: string; memoryId: string }>,
  nameOf: (memoryId: string) => string,
): Outcome {
  const recorded = new Set(result.memoryIds ?? ops.map(op => op.memoryId))
  const done = ops.filter(op => recorded.has(op.memoryId))
  return {
    kind: 'tidied', decisionId: result.decisionId,
    rewrites: done.filter(op => op.kind === 'edit').length, deletes: done.filter(op => op.kind === 'forget').length,
    ...(result.isPartial === true ? { partial: { kept: [...recorded].map(nameOf), changed: (result.unrecordedIds ?? []).map(nameOf) } } : {}),
  }
}

/** 建议块的理由：视图带了非空的说明就用它，缺失或为空时用这种卡的固定说法（给 undefined 就不出理由行）。 */
function reasonOr<F extends string | undefined>(reason: string | undefined, fallback: F): string | F {
  return reason !== undefined && reason.trim() !== '' ? reason : fallback
}

/** 建议的结论在「直接处理」里对应哪一项：都保留对应「都保留，不算冲突」，其余同裁决。 */
function directOfAdopted(adopted: ResolveVerdict | undefined): ResolveVerdict | undefined {
  const { keepBoth, notConflict } = CONFLICT_ACTION_VERDICTS.horizontal
  return adopted === keepBoth ? notConflict : adopted
}

/** 记忆在别的项目里（相对借来的会话所在项目）时返回项目路径。 */
function otherProject(memory: MemoryCardData | null, session: BorrowedSession): string | undefined {
  if (memory?.workspacePath === undefined) return undefined
  return session.kind === 'ready' && belongsTo(session, memory.workspacePath) ? undefined : memory.workspacePath
}

/** 记忆卡上的作用域：在别的项目里写项目名，在本项目里照常写「本项目」。 */
export function projectNameOf(session: BorrowedSession, t: Translate): (memory: MemoryCardData) => string | undefined {
  return (memory) => {
    const other = otherProject(memory, session)
    return other === undefined ? undefined : projectLabel(other, t)
  }
}

/** 记忆文件全文 → 正文（去掉 frontmatter）。 */
function bodyOf(text: string): string {
  const m = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text)
  return (m === null ? text : text.slice(m[0].length)).trim()
}

/** 「全部」里每张卡标题后的范围名胶囊（条目属于哪些范围）；选了具体范围时为空，不画。由列表按行给出。 */
export const ItemScopeNames = createContext<readonly string[]>([])

/** 这张卡是最近一次体检新增、这一趟还算「新」的：标题后先跟「新」胶囊。由列表按行给出。 */
export const ItemIsNew = createContext(false)

/** 这张卡来自哪里（「体检」「记忆梦境」「工作区」）：不止一种来源、来源选着「全部」时才给，其余为 undefined、不画。由列表按行给出。 */
export const ItemSourceName = createContext<string | undefined>(undefined)

/**
 * 批量选择时这张卡的勾选框：给了就在档位图标的位置画勾选框，不画图标；不在选择状态、这张卡不能选时为 undefined。由列表按行给出。
 * label 是读屏念的「选中某某」。
 */
export const ItemPick = createContext<{ isPicked: boolean; label: string; onToggle: () => void } | undefined>(undefined)

/** 记忆页处理视图里条目标题后的胶囊：「新」（ItemIsNew）在前，再是来源（ItemSourceName），「全部」里的范围名（ItemScopeNames）在后。 */
export function ScopeChips() {
  const t = useT()
  const scopes = useContext(ItemScopeNames)
  const isNew = useContext(ItemIsNew)
  const source = useContext(ItemSourceName)
  return (
    <>
      {isNew ? <span className="pm-pending-scope"><Chip variant="neutral">{t('pending.new')}</Chip></span> : null}
      {source !== undefined ? <span className="pm-pending-scope pm-pending-source"><Chip variant="neutral">{source}</Chip></span> : null}
      {scopes.map((name, i) => <span key={i} className="pm-pending-scope"><Chip variant="neutral">{name}</Chip></span>)}
    </>
  )
}

/**
 * 卡片标题前的档位图标：按这张卡所在的档（列表按行给出），不在待处理列表里时不画。只是装饰，档名行已经说清是哪一档。
 * 批量选择时（ItemPick）同一位置换成勾选框。
 */
export function TierMark() {
  const level = useContext(TierLevel)
  const pick = useContext(ItemPick)
  if (level === undefined) return null
  return (
    <span className="pm-pending-mark">
      {pick === undefined
        ? <StatusMarker kind={TIER_MARKER[level]} />
        : <input type="checkbox" className="pm-pending-pick" aria-label={pick.label} checked={pick.isPicked} onChange={pick.onToggle} />}
    </span>
  )
}

/**
 * 卡片右上角的叉：严重一档（只有密钥卡）叫「这是误报」，需处理一档叫「暂不处理」（这件事先放着，涉及的内容不变就不再提），
 * 建议关注一档叫「不再提醒」。名字按卡片所在的档取，各卡种只给点了发什么。
 */
export function TierDismiss({ unavailable, onClick }: { unavailable: string | undefined; onClick: () => void }) {
  const t = useT()
  const level = useContext(TierLevel)
  const label = level === 'must-fix' ? 'pending.dismiss.misreport' : level === 'your-call' ? 'pending.dismiss.later' : 'pending.dismiss'
  return <DismissButton label={t(label)} unavailable={unavailable} onClick={onClick} />
}

/**
 * 待处理的卡：标题前是档位图标（TierMark），右上角可放叉（aside），标题下可跟一行说明（note）。
 * focusable：结果卡可以接住焦点（tabIndex=-1），确认收起后原来的按钮没了就落在它上面。
 */
export function Card({ title, aside, note, focusable = false, children }: {
  title: ReactNode
  aside?: ReactNode
  note?: ReactNode
  focusable?: boolean
  children: ReactNode
}) {
  const isMarked = useContext(TierLevel) !== undefined
  const className = ['pm-pending-item', isMarked && 'pm-pending-item--marked'].filter(Boolean).join(' ')
  return (
    <article className={className} tabIndex={focusable ? -1 : undefined}>
      <header className="pm-pending-head">
        <TierMark />
        <h3 className="pm-pending-title">{title}</h3>
        <ScopeChips />
        {aside !== undefined ? <div className="pm-pending-aside">{aside}</div> : null}
      </header>
      <div className="pm-pending-body">
        {note !== undefined ? <p className="pm-pending-note">{note}</p> : null}
        {children}
      </div>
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
  const t = useT()
  return <MemoryCard memory={memory} now={now} typeLabel={typeLabel(memory.type)} projectName={projectName ?? projectNameOf(session, t)(memory)} collapsible={collapsible} badge={badge} />
}

/** 卡片标题；处理前的卡和处理后的结果卡共用，别的项目里的提升候选两处都写项目名。 */
export function titleOf(item: TodoItem, t: Translate, session: BorrowedSession): string {
  switch (item.kind) {
    case 'project-switch': return item.candidates.length === 1 ? t('pending.switch.title.one') : t('pending.switch.title', { n: formatNumber(item.candidates.length) })
    case 'secret': return t('pending.secret.title')
    case 'conflict-horizontal': return item.summary || t('conflict.title')
    case 'conflict-vertical': return item.summary || t('conflict.title')
    case 'promote-candidate': {
      const other = otherProject(item.memory, session)
      return other !== undefined ? t('pending.promote.titleIn', { name: projectLabel(other, t) }) : t('pending.promote.title')
    }
    case 'overflow': return t('pending.overflow.title')
    case 'unreadable-file': return t('pending.unreadable.title')
    case 'advice': return adviceTitle(item.type, item.memories.length, t)
    case 'missed-change': return t('pending.missed.title')
    case 'exception': return t(item.baselineRef !== undefined ? 'pending.exception.titleBaseline' : 'pending.exception.title')
    case 'premise-changed': return t('pending.premise.title')
    case 'cross-duplicate': return t('pending.crossDup.title')
    case 'important-pending': return t(heldTitleKey(item))
    case 'global-default': return t('pending.globalDefault.title', { n: formatNumber(item.projects.length) })
    case 'dreams-draft': return t(`pending.draft.title.${item.draftKind}`)
  }
}

/** 「重要、等你定」的标题：按没有直接处理的原因；锁定的再按原来是哪种发现。 */
function heldTitleKey(item: Item<'important-pending'>): LocaleKey {
  if (item.cause === 'important') return 'pending.held.title.important'
  return item.fromKind === 'conflict' ? 'pending.held.title.lockedConflict' : 'pending.held.title.lockedMissed'
}

// —— 密钥 ——

/**
 * 密钥卡：右上角的叉「这是误报」先弹模态确认框，确认后发 misreport-secret，结果行没有撤销。
 * 误报只管提示（卡、红线、给模型的密钥提示）；遮盖和卡上的拦截不变，卡面照旧打码、不能就地改。
 */
export function SecretCard({ item, session, now, typeLabel, onDone }: CardProps<'secret'>) {
  const t = useT()
  const gateway = useGateway()
  const action = useCardAction(session, { onOk: (_result, command) => { onDone({ kind: command.cmd === 'misreport-secret' ? 'misreported' : 'hard-deleted' }) } })
  /** 本机临时展开的原文：只在这个组件的内存里，收起或离开页面就没了。卡面和误报确认框共用。 */
  const [revealed, setRevealed] = useState<string | null | undefined>(undefined)
  const [confirming, setConfirming] = useState(false)
  const [isMisreporting, setMisreporting] = useState(false)
  const { memory } = item
  const show = () => {
    if (session.kind !== 'ready') return
    void gateway.readFile(session.sessionId, memory.filePath).then((text) => { setRevealed(text === undefined ? null : bodyOf(text)) })
  }
  const open = () => { void gateway.openPath(memory.filePath, 'open').then((ok) => { if (!ok) action.fail(t('pending.openFailed')) }) }
  // 密钥卡的记忆都定位得到作用域：视图按作用域查出来的
  const scope = scopeOfMemory(memory)!
  return (
    <Card title={t('pending.secret.title')} aside={<TierDismiss unavailable={action.unavailable} onClick={() => { setMisreporting(true) }} />}>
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
            <Button onClick={open}>{t('pending.secret.open')}</Button>
            <Button variant="danger" unavailable={action.unavailable} onClick={() => { setConfirming(true) }}>{t('pending.secret.delete')}</Button>
          </div>
        )}
      {action.feedback}
      {isMisreporting
        ? (
          <MisreportConfirm
            session={session}
            memory={memory}
            scope={scope}
            revealed={revealed}
            onShow={show}
            onHide={() => { setRevealed(undefined) }}
            onCancel={() => { setMisreporting(false) }}
            onConfirm={() => {
              setMisreporting(false)
              action.run({ cmd: 'misreport-secret', memoryId: memory.id, layer: scope, base: baseOf(memory) })
            }}
          />
        )
        : null}
    </Card>
  )
}

/**
 * 误报确认框（模态，复用设置页的 Dialog）：这条记忆（照旧打码，可显示原文）、确认后的后果、小字；初始焦点在「取消」。
 * 后果按这张卡所属范围此刻还有几张密钥卡写（从待处理视图数，不看页面选中的范围）：只剩这一处写恢复打分，还有别的写还有几处。
 */
function MisreportConfirm({ session, memory, scope, revealed, onShow, onHide, onCancel, onConfirm }: {
  session: BorrowedSession
  memory: MemoryCardData
  scope: Scope
  revealed: string | null | undefined
  onShow: () => void
  onHide: () => void
  onCancel: () => void
  onConfirm: () => void
}) {
  const t = useT()
  const pending = useGateway().useView(session, 'pending')
  // 密钥卡就是从这份视图画出来的，视图此刻一定就绪
  if (pending.status !== 'ready') throw new Error(`待处理视图没就绪（${pending.status}），不会有密钥卡`)
  // 同一范围里别的密钥卡（这张卡所属的范围，不是页面选中的范围）
  const others = pending.data.items.filter(i => i.kind === 'secret' && i.memory.id !== memory.id && pendingItemScopes(i).some(s => sameScope(s, scope))).length
  const isGlobal = scope.kind === 'global'
  const first = others === 0
    ? t(isGlobal ? 'pending.secret.misreport.only.global' : 'pending.secret.misreport.only.workspace')
    : others === 1
      ? t(isGlobal ? 'pending.secret.misreport.more.global.one' : 'pending.secret.misreport.more.workspace.one', { n: formatNumber(others) })
      : t(isGlobal ? 'pending.secret.misreport.more.global' : 'pending.secret.misreport.more.workspace', { n: formatNumber(others) })
  return (
    <Dialog
      title={t('pending.secret.misreport.title')}
      closeLabel={t('pending.secret.misreport.close')}
      onClose={onCancel}
      footer={(
        <>
          <Button data-autofocus onClick={onCancel}>{t('pending.cancel')}</Button>
          <Button variant="danger" onClick={onConfirm}>{t('pending.secret.misreport.confirm')}</Button>
        </>
      )}
    >
      <div className="pm-mc">
        <p className="pm-mc-text">{typeof revealed === 'string' ? revealed : memory.content}</p>
        <div className="pm-mc-more">
          <button type="button" className="pm-mc-toggle" onClick={typeof revealed === 'string' ? onHide : onShow}>
            {t(typeof revealed === 'string' ? 'pending.secret.misreport.hide' : 'pending.secret.misreport.show')}
          </button>
        </div>
        {revealed === null ? <p className="pm-pending-text">{t('pending.secret.readFailed')}</p> : null}
      </div>
      <div className="pm-misreport-text">
        <p className="pm-misreport-consequence">{t('conflict.twoSentences', { first, second: t('pending.secret.misreport.masked') })}</p>
        <p className="pm-misreport-note">{t('pending.secret.misreport.note')}</p>
      </div>
    </Dialog>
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

export function HorizontalCard({ item, session, now, typeLabel, onDone, onRefused, onOpenRun }: CardProps<'conflict-horizontal'> & { onOpenRun: (runId: string) => void }) {
  const t = useT()
  const preferred = item.preferredId === undefined ? undefined
    : item.left?.id === item.preferredId ? { side: 'A', memory: item.left }
      : item.right?.id === item.preferredId ? { side: 'B', memory: item.right } : undefined
  const preferredNote = preferred === undefined ? undefined
    : t(preferred.memory.sourceMode === 'user-explicit' ? 'pending.conflict.preferredExplicit' : 'pending.conflict.preferred', { side: preferred.side })
  // 用户手动指出的：原因排在标题下第一句，偏向哪条的说明挪到下一行（这种卡没有梦境那句）
  const reason = item.isUserRaised === true ? missReasonText(item.missReason, t) : undefined
  const note = reason ?? preferredNote
  const detail = reason !== undefined ? preferredNote : dreamsReviewNote(item, onOpenRun, t)
  const [openFailures, bump] = useOpenFailures()
  /** 卡底动作块报上来的：正在给这张卡生成建议。 */
  const [isGenerating, setGenerating] = useState(false)
  const later = useLater(item.decisionId, session, onDone, onRefused, isGenerating)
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
        projectName={projectNameOf(session, t)}
        headExtra={<>{item.isUserRaised === true ? <span className="pm-pending-scope"><Chip variant="neutral">{t('pending.raised.marker')}</Chip></span> : null}<ScopeChips /><SourceCheckChip value={item.sourceCheck} /></>}
        metaEndOf={m => openMemory(m, bump)}
        aside={later.cross}
        footer={<><HorizontalActions item={item} session={session} onDone={onDone} onRefused={onRefused} onGenerating={setGenerating} openFailures={openFailures} />{later.feedback}</>}
      />
    </div>
  )
}

/**
 * 冲突类卡（横向、垂直、「重要、等你定」）右上角的「暂不处理」：发现有的 resolve dismiss，点了直接生效，结果行按裁决写。
 * 叉在卡头、其余动作在卡底的动作块里，各用一个命令往返；叉的失败写在卡底动作块下面。
 * isGenerating：卡上正在生成建议，叉同卡底动作一样不发命令，按不可点画。
 */
export function useLater(decisionId: string, session: BorrowedSession, onDone: (outcome: Outcome) => void, onRefused: () => void, isGenerating = false): { cross: ReactNode; feedback: ReactNode } {
  const t = useT()
  const action = useCardAction(session, { onOk: resolvedTo(onDone), onHandledElsewhere: onRefused }, isGenerating)
  return {
    cross: <TierDismiss unavailable={isGenerating ? t('pending.suggestion.busy') : action.unavailable} onClick={() => { action.run({ cmd: 'resolve', decisionId, verdict: 'dismiss' }) }} />,
    feedback: action.feedback,
  }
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

/** 梦境核实过这一对的那句说明：拿不准，或这次没有改（那次运行的记录还在时后接「看原因 ›」）。没核实过的没有。 */
export function dreamsReviewNote({ dreamsNote, dreamsRunId }: Pick<Extract<PendingItem, { kind: 'conflict-horizontal' }>, 'dreamsNote' | 'dreamsRunId'>, onOpenRun: (runId: string) => void, t: Translate): ReactNode {
  if (dreamsNote === 'reviewed') return t('pending.dreams.reviewed')
  if (dreamsNote !== 'unchanged') return undefined
  return (
    <>
      {t('pending.dreams.unchanged')}
      {dreamsRunId === undefined ? null : <>{' '}<button type="button" className="pm-link pm-dreams-why" onClick={() => { onOpenRun(dreamsRunId) }}>{t('pending.dreams.why')}</button></>}
    </>
  )
}

/** 成员为空时按钮不可用的原因：视图标出这次没读到的，让先体检；其余是找不到了。 */
export function missingHintOf(item: { isMemberUnlocated?: true }, t: Translate): string {
  return t(item.isMemberUnlocated === true ? 'conflict.unreadHint' : 'conflict.missingHint')
}

/** 栏里「打开文件」失败的次数：图标在卡头的栏里，失败的提示由卡底的动作写（useFailOnOpen）。 */
export function useOpenFailures(): [number, () => void] {
  const [count, setCount] = useState(0)
  return [count, () => { setCount(n => n + 1) }]
}

/** 打开文件又失败了一次：卡上写一句（沿用打开文件失败的文案）。 */
export function useFailOnOpen(failures: number, action: CardAction) {
  const t = useT()
  const fail = useRef(action.fail)
  fail.current = action.fail
  useEffect(() => { if (failures > 0) fail.current(t('pending.openFailed')) }, [failures])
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
 * 不能交给模型时卡上写的原因（同 canHandToModel 的判定），按先后取第一条：有一方含密钥、有一方卡上没有版本（digest）、拿不到模型、
 * 两条不在一起（isBatch 时要同一作用域，否则不能跨项目）；垂直冲突最后是指令文件读不到（视图的 no-baseline）。
 * 成员读不到时不写（成员读不到有自己的说法）；能交给模型时为 undefined。
 */
export function blockedReasonOf(members: readonly (MemoryCardData | null)[], isModelUnavailable: boolean, t: Translate, extra?: string, isBatch = false): string | undefined {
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
  if (present.length === 2 && !canHandToModel(present, false, isBatch)) return t(isBatch ? 'pending.unified.notOneScope' : 'pending.unified.crossProject')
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
 * 横向冲突卡（记忆页）A、B 下面的整块：处理建议块、卡底按钮行。
 * - 有建议时「按建议处理」（主按钮）发 apply-proposal，只带条目 id 和建议 id，一次落盘、不加确认——建议内容（融合稿也在）都在卡上，
 *   删掉的一方进最近删除、能撤销。保留一方时要删的那条含高危密钥会彻底删除，先原位确认（融合建议不会碰到：含高危密钥的不生成建议）。
 *   建议块「建议：」下面一行写按建议处理后哪条去哪；建议回查过两条的出处时，后面再写这一句。
 * - 直接处理（保留 A、保留 B、新的替换旧的、都保留不算冲突；一条全局一条项目时加记成例外；不列建议本身那一项）不过模型：
 *   点了原位确认一句，再走现有裁决命令 resolve。卡面上一律没有直接处理，都在「其他处理」里。
 * - 能交给模型（canHandToModel）时「其他处理」是输入区（proposal.tsx），直接处理在它上面；没有建议时主按钮是建议块里的「给出建议」。
 *   不能交给模型时不给「给出建议」，「其他处理」只展开直接处理和原因，有建议时「按建议处理」照常。
 *   卡上的请求回 llm-unavailable 后同卡按不能交给模型排。生成中（单卡、后台、全部补上）按钮行留空，只有建议块的进度。
 *   方案的「应用」发 apply-proposal 带方案（含依据版本）；回 stale 说明两条被改过，方案作废、输入区写明原因。
 * - 采纳时服务端回 stale（建议已换了一份，或两条在建议生成后被改过）：什么都没动。卡上这份建议当作失效，建议块写明原因、
 *   退化成没有建议的样子；视图带来另一份建议（id 不同）时照常显示。
 */
function HorizontalActions({ item, session, onDone, onRefused, onGenerating, openFailures }: Pick<CardProps<'conflict-horizontal'>, 'item' | 'session' | 'onDone' | 'onRefused'> & {
  /** 正在生成建议与否（卡头的叉跟着它）。 */
  onGenerating: (isGenerating: boolean) => void
  openFailures: number
}) {
  const t = useT()
  const daysText = useDaysText()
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
  /** 「直接处理」里和建议是同一回事的那项：建议都保留时是「都保留，不算冲突」。 */
  const asDirect = directOfAdopted(adopted)
  const merging = suggestion?.action === 'merge' ? mergeSidesOf(suggestion.ops, item.left, item.right) : undefined
  const { left, right } = item
  const isModelUnavailable = model.status === 'unavailable' || isModelGone
  const canRequest = canHandToModel([left, right], isModelUnavailable)
  /** 不能交给模型时「其他处理」展开的直接处理（不过模型）。 */
  const [isOptionsOpen, setOptionsOpen] = useState(false)
  // 展开时才问到拿不到模型：换成直接处理那一排；成员变了（含密钥等）照旧收起
  const slot = useRequestSlot(item.decisionId, canRequest, () => { if (isModelUnavailable) setOptionsOpen(true) })
  /** 正在给这张卡生成建议（单卡、「全部补上」轮到、后台生成）：整张卡不发命令，开着的确认、选版本和直接处理都收起。 */
  const isGenerating = isSuggesting || (suggestion === undefined && (item.isGeneratingSuggestion === true || isBatchCurrent))
  useEffect(() => {
    onGenerating(isGenerating)
    if (!isGenerating) return
    setAsking(undefined)
    setPickingVersions(false)
    setOptionsOpen(false)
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
  useFailOnOpen(openFailures, action)
  const run = (command: MemoryCommand) => {
    sent.current = sentKindOf(command)
    action.run(command)
  }
  const reason = action.unavailable
  const isUnreadable = left === null || right === null
  const isRequesting = canRequest && slot.isOpen
  /** 「其他处理」面板此刻画没画：画面板、原位确认放面板里还是卡底，都按它。成员读不到时不画。 */
  const isOptionsPanel = isOptionsOpen && !canRequest && !isUnreadable
  const isPanelShown = (isRequesting && !isUnreadable) || isOptionsPanel
  // 能交给模型了、或成员读不到了，就不再画直接处理那块面板，展开记号复位，之后条件变回来也不自己弹开；
  // 面板收起（点「取消」、输入区关掉、条件变了）时，面板里的原位确认一起清掉
  useEffect(() => {
    if (isOptionsOpen && (canRequest || isUnreadable)) setOptionsOpen(false)
    if (!isPanelShown) setAsking(ask => (ask?.kind === 'rule' ? undefined : ask))
  }, [isOptionsOpen, canRequest, isUnreadable, isPanelShown])
  const blocked = canRequest ? undefined : blockedReasonOf([left, right], isModelUnavailable, t)
  const noSuggestion = item.noSuggestion ?? (isStale ? { code: 'not-generated' as const } : undefined)
  /** 没有建议、能交给模型时，「给出建议」「其他处理」那一行由建议块画在说明行下面。 */
  const isRowInSuggestion = canRequest && suggestion === undefined && noSuggestion !== undefined
  const giveUp = () => { setModelGoneIn(session.kind === 'ready' ? session.sessionId : undefined); slot.close() }
  /** 每种裁决留哪边、删哪边；两边都留的不删。 */
  const sides = (verdict: ResolveVerdict) => (verdict === horizontal.keepA ? { keep: 'A', drop: 'B', loser: right } as const
    : verdict === horizontal.keepB ? { keep: 'B', drop: 'A', loser: left } as const : undefined)
  const isPurge = (verdict: ResolveVerdict) => sides(verdict)?.loser?.hasSecret === true
  const adopt = () => {
    if (suggestion !== undefined) run({ cmd: 'apply-proposal', decisionId: item.decisionId, suggestionId: suggestion.id })
  }
  const rule = (verdict: DirectVerdict) => { run({ cmd: 'resolve', decisionId: item.decisionId, verdict }) }
  /** 直接处理（「其他处理」里的一项）：「新的替换旧的」先选留作当前的那条，其余原位确认。 */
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

  // 按建议处理的后果用名称指代被删的那条，写在卡底按钮左边
  const adoptNote = merging !== undefined ? undefined
    : adopted === undefined ? undefined
    : adopted === horizontal.keepBoth ? t('pending.unified.conflict.keepBoth')
      : isPurge(adopted) ? t('pending.unified.conflict.purge', { drop: nameOf(sides(adopted)!.loser, sides(adopted)!.drop) })
        : daysText('pending.unified.conflict.drop', { drop: nameOf(sides(adopted)!.loser, sides(adopted)!.drop) })
  // 两条都回查到出处时先交代一句（由服务端按实际放进提示词的片段定）；没回查到就不提
  const sourced = suggestion?.isSourced === true ? t('pending.suggestion.sourced') : undefined
  const hasAdopt = adopted !== undefined || merging !== undefined
  /** 两边都留的直接处理的原位确认：问句和确认按钮。 */
  const keepPair = {
    [horizontal.notConflict]: { question: t('pending.conflict.confirmNotConflict'), label: t('pending.conflict.notConflict') },
    [horizontal.exception]: { question: t('pending.conflict.confirmException'), label: t('pending.conflict.exception') },
  } as Partial<Record<ResolveVerdict, { question: string; label: string }>>

  // 成员读不到：建议块的位置只写一句原因，卡上不出按钮行
  if (left === null || right === null) return <><AdviceNote label="note">{missingHintOf(item, t)}</AdviceNote>{action.feedback}</>
  // 记成例外只给一条全局、一条项目的一对
  const directVerdicts = conflictDirectVerdicts(undefined, isGlobalProjectPair(left.scope, right.scope))
  // 原位确认：直接处理里点的（rule）换掉面板里那一排，按建议处理要彻底删除的（adopt）在卡底。
  let confirm: ReactNode = null
  if (asking !== undefined && isPurge(asking.verdict)) {
    const { keep, drop } = sides(asking.verdict)!
    confirm = (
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
    confirm = (
      <SoftDeleteConfirm
        question={side === undefined ? pair?.question : t('pending.conflict.confirmKeep', { drop: side.drop })}
        confirmLabel={side === undefined ? pair?.label : t(side.keep === 'A' ? 'pending.conflict.keepA' : 'pending.conflict.keepB')}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking) }}
      />
    )
  }
  // 直接处理里点的只在面板里；面板没画时它已不算数（随后清掉），卡底只放按建议处理要彻底删除的那个
  const isAskInPanel = asking?.kind === 'rule' && isPanelShown
  let row: ReactNode = null
  if (asking?.kind === 'adopt') {
    row = confirm
  } else if (isPickingVersions) {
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
  } else if (isOptionsPanel) {
    row = (
      <OptionsPanel
        label={askOf(2, t)}
        options={directVerdicts.filter(v => v !== asDirect).map(verdict => verdictOption(verdict, t(DIRECT_LABEL[verdict]), 'confirm', () => {
          if (verdict === horizontal.asVersions) setOptionsOpen(false)
          pick(verdict)
        }))}
        confirm={isAskInPanel ? confirm : undefined}
        note={blocked}
        unavailable={reason}
        onClose={() => { setOptionsOpen(false) }}
      />
    )
  } else if (!isRequesting && !isGenerating && !isRowInSuggestion) {
    row = (
      <ActionRow
        primary={hasAdopt ? { onClick: () => { if (adopted !== undefined && isPurge(adopted) && suggestion !== undefined) setAsking({ kind: 'adopt', verdict: adopted, suggestionId: suggestion.id }); else adopt() } } : undefined}
        onOther={canRequest ? slot.open : () => { setOptionsOpen(true) }}
        unavailable={reason}
        note={adoptNote}
      />
    )
  }
  return (
    <>
      <SuggestionBlock
        // 输入区开着时建议块不写回查出处那句，免得和方案的去向混在一起
        consequence={isRequesting ? undefined : sourced}
        decisionId={item.decisionId} left={left} right={right} suggestion={suggestion}
        noSuggestion={noSuggestion} isGenerating={item.isGeneratingSuggestion === true}
        // 失效的提示只在视图没有更新的原因时写：之后生成失败、模型判断不了，写视图给的原因
        notice={isStale && (item.noSuggestion === undefined || item.noSuggestion.code === 'not-generated') ? t(canRequest ? 'pending.suggestion.staleRequest' : 'pending.suggestion.stale') : undefined}
        isDreamsPending={item.dreamsNote === 'pending'}
        session={session} onRefused={onRefused}
        canGenerate={canRequest} isModelGone={isModelGone} onUnavailable={giveUp} onBusyChange={setSuggesting}
        blocked={blocked} onRequest={slot.open} isRequesting={isRequesting || asking !== undefined || isPickingVersions} requestUnavailable={reason}
      />
      {/* 有建议而不能交给模型时另起一行写原因（同「重要、等你定」卡；展开「其他处理」时写在输入区里）；没有建议时原因在建议块的说明行里 */}
      {suggestion !== undefined && blocked !== undefined && !isOptionsOpen ? <AdviceNote label="note">{blocked}</AdviceNote> : null}
      {isRequesting
        ? (
          <ProposalRequest
            decisionId={item.decisionId} left={left} right={right} session={session}
            options={directVerdicts.filter(v => v !== asDirect).map(verdict => verdictOption(verdict, t(DIRECT_LABEL[verdict]), 'confirm', () => { pick(verdict) }))}
            confirm={isAskInPanel ? confirm : undefined}
            // 建议已是融合时不再给「两者融合」
            requests={requestsBesideSuggestion(conflictRequestsOf(COMMON_REQUESTS.horizontal, conflictModelActions('horizontal')), merging !== undefined ? 'merge' : undefined)}
            // 生成建议期间（单卡、「全部补上」轮到、后台生成）输入区收起但不卸载：写了一半的要求等生成结束后还在
            unavailable={action.unavailable} isHidden={isPickingVersions || isGenerating} voided={voided}
            discardAsk={slot.isAskingDiscard
              ? <SoftDeleteConfirm question={t('library.edit.discard')} confirmLabel={t('library.edit.discardConfirm')} onCancel={slot.keep} onConfirm={slot.discard} />
              : undefined}
            onClose={slot.close}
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
  const [openFailures, bump] = useOpenFailures()
  /** 此刻要应用的那一份（建议或刚生成的方案）改的是哪个指令文件里的一句；不是这种处理时为 undefined。 */
  const [ruleEditFile, setRuleEditFile] = useState<string | undefined>(undefined)
  /** 同横向：卡底动作块报上来的，正在生成建议。 */
  const [isGenerating, setGenerating] = useState(false)
  const later = useLater(item.decisionId, session, onDone, onRefused, isGenerating)
  return (
    <div className="pm-pending-item">
      <VerticalConflictRuling
        layout="wide"
        memory={item.memory}
        baselineRef={item.baselineRef}
        baseline={item.baseline}
        baselineEnd={item.baseline === undefined ? undefined : openBaseline(item.baseline, bump)}
        now={now}
        title={titleOf(item, t, session)}
        isMemberUnlocated={item.isMemberUnlocated === true}
        typeLabel={typeLabel}
        projectName={projectNameOf(session, t)}
        headExtra={<ScopeChips />}
        metaEndOf={m => openMemory(m, bump)}
        baselineNote={ruleEditFile === undefined ? undefined : t('pending.ruleEdit.cardNote', { file: ruleEditFile })}
        aside={later.cross}
        footer={<><VerticalActions item={item} session={session} onDone={onDone} onRefused={onRefused} onRuleEditFile={setRuleEditFile} onGenerating={setGenerating} openFailures={openFailures} />{later.feedback}</>}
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
 * 垂直冲突卡（记忆页）记忆和指令文件那一句下面的整块，结构同横向（HorizontalActions）：建议块、卡底按钮行。
 * - 建议三种：改写这条记忆（带改写稿，采纳走 apply-proposal、记 plan-applied、可撤销）、以文件为准删除这条（记现有裁决 keep-right）、
 *   都保留（记 keep-both）。按建议处理只带条目 id 和建议 id；删除时这条含高危密钥会彻底删除，先原位确认。
 *   这三种都不改指令文件；第四种「改指令文件里的这一句」（edit-rule）先发 prepare-rule-edit，原位确认块确认后才发 apply-rule-edit 改那一行。
 * - 直接处理「以文件为准，删除这条」「都保留，不算冲突」不过模型：原位确认后走裁决命令 resolve（keep-right / keep-left）。
 * - 「其他处理」同横向，输入区的直接处理多一个「改写这条记忆」（填要求）。
 * - 「给出建议」、按建议处理、其他处理在哪个会话里都能做：服务端按这条记忆对应的指令文件核对。
 *   按建议处理时服务端回 stale（建议换了一份、记忆或指令文件改过）同横向：卡上这份建议当作失效。
 * - 改指令文件里的一句：准备通过后按钮行（方案则是输入区）原位换成确认块，开着和命令在途时这张卡不发别的命令。
 *   准备或应用回内容、来源或依据失效（stale、不能改、写前发现文件变了）后，这一份不再给「按建议处理」「应用」，留着复制和其他处理；
 *   凭据失效、拿不到写锁、读写出错可以再点。没记上的两种结果原位写一句，不换结果卡。
 */
function VerticalActions({ item, session, onDone, onRefused, onRuleEditFile, onGenerating, openFailures }: Pick<CardProps<'conflict-vertical'>, 'item' | 'session' | 'onDone' | 'onRefused'> & {
  /** 此刻要应用的那一份改的是哪个指令文件里的一句（标题下那一句跟着它）。 */
  onRuleEditFile: (fileName: string | undefined) => void
  /** 正在生成建议与否（卡头的叉跟着它）。 */
  onGenerating: (isGenerating: boolean) => void
  openFailures: number
}) {
  const t = useT()
  const daysText = useDaysText()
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
  const canRequest = canHandToModel([memory], isModelUnavailable) && !isNoBaseline
  /** 不能交给模型时「其他处理」展开的直接处理（不过模型）。 */
  const [isOptionsOpen, setOptionsOpen] = useState(false)
  // 展开时才问到拿不到模型：换成直接处理那一排；成员变了（含密钥等）照旧收起
  const slot = useRequestSlot(item.decisionId, canRequest, () => { if (isModelUnavailable) setOptionsOpen(true) })
  const isStale = staleId !== undefined && (item.suggestion === undefined || item.suggestion.id === staleId)
  const suggestion = isStale ? undefined : item.suggestion
  /** 同横向：生成建议期间整张卡不发命令，开着的确认收起。 */
  const isGenerating = isSuggesting || (suggestion === undefined && (item.isGeneratingSuggestion === true || isBatchCurrent))
  useEffect(() => {
    onGenerating(isGenerating)
    if (!isGenerating) return
    setAsking(undefined)
    setOptionsOpen(false)
  }, [isGenerating])
  const adopted = suggestion === undefined ? undefined : verdictOfAction(suggestion.action)
  const asDirect = directOfAdopted(adopted)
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
  useFailOnOpen(openFailures, action)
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
  const reason = action.unavailable ?? (confirming !== undefined ? t('pending.awaitingConfirm') : undefined)
  const isUnreadable = memory === null
  const isRequesting = canRequest && slot.isOpen
  /** 「其他处理」面板此刻画没画：画面板、原位确认放面板里还是卡底，都按它。成员读不到时不画。 */
  const isOptionsPanel = isOptionsOpen && !canRequest && !isUnreadable
  const isPanelShown = (isRequesting && !isUnreadable) || isOptionsPanel
  // 能交给模型了、或成员读不到了，就不再画直接处理那块面板，展开记号复位，之后条件变回来也不自己弹开；
  // 面板收起（点「取消」、输入区关掉、条件变了）时，面板里的原位确认一起清掉
  useEffect(() => {
    if (isOptionsOpen && (canRequest || isUnreadable)) setOptionsOpen(false)
    if (!isPanelShown) setAsking(ask => (ask?.kind === 'rule' ? undefined : ask))
  }, [isOptionsOpen, canRequest, isUnreadable, isPanelShown])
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

  // 按建议处理的后果写在卡底按钮左边，建议块里不写后果
  const adoptNote = rewriting !== undefined ? t('pending.unified.vertical.rewrite')
    : ruleEdit !== undefined ? t('pending.unified.ruleEdit', { file: ruleEdit.fileName })
    : adopted === undefined ? undefined
    : adopted === vertical.keepBaseline ? (isPurge(adopted) ? t('pending.unified.vertical.purge') : daysText('pending.unified.vertical.delete'))
      : t('pending.unified.vertical.keepBoth')
  const sourced = suggestion?.isSourced === true ? t('pending.vertical.sourced') : undefined
  // 输入区开着时建议块不写这两句，免得和方案的去向混在一起
  const note = isRequesting ? undefined : sourced
  // 两边都留的处理分成「都保留，不算冲突」和记成例外（同横向）；只有一条记忆，没有「新的替换旧的」。
  // 记成例外和横向同一个判定：只有全局记忆对某个项目的指令文件（这一格归那个项目）时才有效果，其余组合不给
  const isGlobalProject = memory !== null && item.ruleOwner !== undefined && isGlobalProjectPair(memory.scope, item.ruleOwner.kind)
  const direct = ([
    [vertical.keepBaseline, t('pending.vertical.delete')],
    [vertical.notConflict, t('pending.conflict.notConflict')],
    [vertical.exception, t('pending.conflict.exception')],
  ] as const).filter(([verdict]) => verdict !== vertical.exception || isGlobalProject)
  const hasAdopt = adopted !== undefined || rewriting !== undefined || ruleEdit !== undefined

  // 同横向：成员读不到时只写一句原因
  if (memory === null) return <><AdviceNote label="note">{missingHintOf(item, t)}</AdviceNote>{action.feedback}</>
  // 同横向：直接处理里点的换掉面板里那一排，按建议处理要彻底删除的在卡底。
  let confirm: ReactNode = null
  if (asking !== undefined && isPurge(asking.verdict)) {
    confirm = (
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
    confirm = (
      <SoftDeleteConfirm
        question={t(isDelete ? 'pending.vertical.confirmDelete' : isException ? 'pending.vertical.confirmException' : 'pending.vertical.confirmNotConflict')}
        confirmLabel={t(isDelete ? 'pending.vertical.confirmDeleteLabel' : isException ? 'pending.conflict.exception' : 'pending.conflict.notConflict')}
        onCancel={() => { setAsking(undefined) }}
        onConfirm={() => { send(asking) }}
      />
    )
  }
  // 同横向：直接处理里点的只在面板里，卡底只放按建议处理要彻底删除的那个
  const isAskInPanel = asking?.kind === 'rule' && isPanelShown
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
  } else if (asking?.kind === 'adopt') {
    row = confirm
  } else if (isOptionsPanel) {
    row = (
      <OptionsPanel
        label={askOf(1, t)}
        options={direct.filter(([verdict]) => verdict !== asDirect).map(([verdict, label]) => verdictOption(verdict, label, 'confirm', () => { setAsking({ kind: 'rule', verdict }) }))}
        confirm={isAskInPanel ? confirm : undefined}
        note={blocked}
        unavailable={reason}
        onClose={() => { setOptionsOpen(false) }}
      />
    )
  } else if (!isRequesting && !isGenerating && !isRowInSuggestion) {
    row = (
      <ActionRow
        primary={hasAdopt ? { onClick: () => { if (adopted !== undefined && isPurge(adopted) && suggestion !== undefined) setAsking({ kind: 'adopt', verdict: adopted, suggestionId: suggestion.id }); else adopt() } } : undefined}
        onOther={canRequest ? slot.open : () => { setOptionsOpen(true) }}
        unavailable={reason}
        note={adoptNote}
      />
    )
  }
  return (
    <>
      <SuggestionBlock
        consequence={note}
        decisionId={item.decisionId} left={memory} suggestion={suggestion}
        noSuggestion={noSuggestion} isGenerating={item.isGeneratingSuggestion === true}
        notice={isStale && (item.noSuggestion === undefined || item.noSuggestion.code === 'not-generated') ? t(canRequest ? 'pending.suggestion.staleVerticalRequest' : 'pending.suggestion.staleVertical') : undefined}
        session={session} onRefused={onRefused}
        canGenerate={canRequest} isModelGone={isModelGone} onUnavailable={giveUp} onBusyChange={setSuggesting}
        blocked={blocked} onRequest={slot.open} isRequesting={isRequesting || asking !== undefined || confirming !== undefined} requestUnavailable={reason}
      />
      {/* 改指令文件的建议块不写后果说明：回查过出处的那句另起一行 */}
      {ruleEdit !== undefined && note !== undefined ? <AdviceNote label="note">{note}</AdviceNote> : null}
      {ruleNotice !== undefined
        ? (
          <p className="pm-rule-edit-notice" role="status">
            <span>{ruleNotice.text}</span>
            {ruleNotice.copy !== undefined ? <CopyButton text={ruleNotice.copy} label={t('pending.ruleEdit.copyBefore')} /> : null}
          </p>
        )
        : null}
      {/* 有建议而不能交给模型时另起一行写原因（同「重要、等你定」卡；展开「其他处理」时写在输入区里）；没有建议时原因在建议块的说明行里 */}
      {suggestion !== undefined && blocked !== undefined && !isOptionsOpen ? <AdviceNote label="note">{blocked}</AdviceNote> : null}
      {isRequesting
        ? (
          <ProposalRequest
            decisionId={item.decisionId} left={memory} session={session}
            options={direct.filter(([verdict]) => verdict !== asDirect).map(([verdict, label]) => verdictOption(verdict, label, 'confirm', () => { setAsking({ kind: 'rule', verdict }) }))}
            confirm={isAskInPanel ? confirm : undefined}
            // 建议已是改写时不再给「改写这条记忆」
            requests={requestsBesideSuggestion(COMMON_REQUESTS.vertical, rewriting !== undefined ? 'rewrite' : undefined)}
            unavailable={action.unavailable} isHidden={isGenerating || confirming !== undefined} voided={voided}
            discardAsk={slot.isAskingDiscard
              ? <SoftDeleteConfirm question={t('library.edit.discard')} confirmLabel={t('library.edit.discardConfirm')} onCancel={slot.keep} onConfirm={slot.discard} />
              : undefined}
            onClose={slot.close}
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
  const gateway = useGateway()
  // 只读这个会话已知的模型状态：页面加载时不问
  const model = gateway.useModel(session, { shouldAsk: false })
  const memory = item.memory
  const action = useCardAction(session, {
    onOk: (result, command) => {
      if (command.cmd === 'promote') onDone({ kind: 'promoted', target: command.target })
      if (command.cmd === 'keep-local') onDone({ kind: 'kept-local' })
      if (command.cmd === 'edit-memory' && memory !== null) {
        onDone({ kind: 'edited', decisionId: result.decisionId, name: command.name, fromChars: memory.content.length, toChars: command.content.length, filePath: result.filePath })
      }
    },
    onHandledElsewhere: onRefused,
  })
  const [isOther, setOther] = useState(false)
  const unavailable = action.unavailable ?? (memory === null ? t('conflict.missingHint') : undefined)
  const keepLocal = () => { action.run({ cmd: 'keep-local', decisionId: item.decisionId }) }
  // 留在本项目由右上角的「暂不处理」承担，「直接处理」里没有这一项
  const options: Option[] = []
  const isModelUnavailable = model.status === 'unavailable'
  let other: ReactNode = null
  if (isOther && memory !== null) {
    other = canHandToModel([memory], isModelUnavailable)
      ? (
        <ModelEditPanel
          memories={[memory]} base={draftOf(memory)} session={session} unavailable={action.unavailable}
          other={{ ask: askOf(1, t), options, requests: COMMON_REQUESTS.promote }}
          onClose={() => { setOther(false) }}
          onApply={(draft) => { action.run(editCommandOf(memory, draft)) }}
        />
      )
      : <OptionsPanel label={askOf(1, t)} options={options} note={blockedReasonOf([memory], isModelUnavailable, t)} unavailable={unavailable} onClose={() => { setOther(false) }} />
  }
  return (
    <Card title={titleOf(item, t, session)} aside={<TierDismiss unavailable={action.unavailable} onClick={keepLocal} />}>
      {memory === null
        ? <p className="pm-pending-text">{t('conflict.missing')}</p>
        : <SingleBox memory={memory} now={now} typeLabel={typeLabel} projectName={projectNameOf(session, t)} onOpenFail={() => { action.fail(t('pending.openFailed')) }} />}
      <PlanBlock
        suggestion={promoteTarget === undefined ? t('pending.promote.configLoading') : t(promoteTarget === 'agents-md' ? 'pending.unified.promote.agentsMd' : 'pending.unified.promote.global')}
      />
      {isOther && memory !== null
        ? other
        : (
          <ActionRow
            primary={{
              unavailable: unavailable ?? (promoteTarget === undefined ? t('pending.promote.configLoading') : undefined),
              onClick: () => { if (promoteTarget !== undefined) action.run({ cmd: 'promote', decisionId: item.decisionId, target: promoteTarget }) },
            }}
            onOther={() => { setOther(true) }}
            unavailable={unavailable}
            note={promoteTarget === undefined ? undefined : t(promoteTarget === 'agents-md' ? 'pending.unified.promote.agentsMdAfter' : 'pending.unified.globalAfter')}
          />
        )}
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
      title={t('pending.overflow.title')}
      aside={<TierDismiss unavailable={action.unavailable ?? (saving ? t('pending.busy') : undefined)} onClick={() => { action.run({ cmd: 'dismiss-overflow', decisionId: item.decisionId }) }} />}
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

/**
 * 读不出的文件：右上角的叉「暂不处理」记下这个文件和卡上的报错原文，报错不变就不再出卡；没有撤销。
 * 这个范围开着记忆梦境时多一句梦境会停在这里（这个范围读不全时梦境整轮不跑），没开或体检视图还没到时不提。
 */
export function UnreadableCard({ item, session, onDone, onRefused }: CardProps<'unreadable-file'>) {
  const t = useT()
  const gateway = useGateway()
  const checkups = gateway.useView(session, 'checkups')
  const action = useCardAction(session, { onOk: () => { onDone({ kind: 'held' }) }, onHandledElsewhere: onRefused })
  const open = (how: 'open' | 'reveal') => {
    void gateway.openPath(item.filePath, how).then((ok) => { if (!ok) action.fail(t('pending.openFailed')) })
  }
  const duty = checkups.status === 'ready' ? checkups.data.scopes.find(s => sameScope(s.scope, item.layer))?.checkupDuty : undefined
  return (
    <Card
      title={t('pending.unreadable.title')}
      aside={<TierDismiss unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'hold-unreadable', layer: item.layer, filePath: item.filePath, error: item.error }) }} />}
    >
      <p className="pm-pending-path">{item.relativePath}</p>
      <pre className="pm-pending-error-text">{item.error}</pre>
      <AdviceNote>
        {isDreamsScope(duty)
          ? t('conflict.twoSentences', { first: t('pending.unreadable.body'), second: t(item.layer.kind === 'global' ? 'pending.unreadable.dreams.global' : 'pending.unreadable.dreams.workspace') })
          : t('pending.unreadable.body')}
      </AdviceNote>
      <div className="pm-pending-actions">
        <Button onClick={() => { open('reveal') }}>{t(isMac() ? 'pending.unreadable.revealMac' : 'pending.unreadable.revealOther')}</Button>
        <Button onClick={() => { open('open') }}>{t('pending.unreadable.open')}</Button>
      </div>
      {action.feedback}
    </Card>
  )
}

// —— 建议整理 ——

/** 每类建议的标题（卡片标题、不再提醒的列表）。卡面写法见 SingleAdviceCard、AdviceGroupCard，指向的旧记忆已不在见 AdviceCard。 */
const ADVICE_COPY = {
  expired: { title: 'pending.advice.expired.title' },
  stale: { title: 'pending.advice.stale.title' },
  bloat: { title: 'pending.advice.bloat.title' },
  redundancy: { title: 'pending.advice.redundancy.title' },
  orphan: { title: 'pending.advice.orphan.title' },
  misplaced: { title: 'pending.advice.misplaced.title' },
  unclear: { title: 'pending.advice.unclear.title' },
} as const satisfies Record<AdviceType, { title: LocaleKey }>

/**
 * 问题类型的显示名（卡片标题、结果卡、不再提醒的列表）。内容重复只涉及一条记忆时是这条和指令文件重复（两条以上是记忆之间重复），
 * 单独叫「和指令文件重复」。
 */
export function adviceTitle(type: AdviceType, memoryCount: number, t: Translate): string {
  return t(type === 'redundancy' && memoryCount === 1 ? 'pending.advice.redundancyBaseline.title' : ADVICE_COPY[type].title)
}

/**
 * 标题行右上角的叉「不再提醒」：发 ignore-advice，带这一项的类型和全部记忆（内容重复是整组），每条带卡片上那一份的作用域和卡片版本。
 * 很久没确认的不给：它的出路是「仍然有效」或删除。
 */
function IgnoreButton({ item, action }: { item: Item<'advice'>; action: CardAction }) {
  const command = ignoreCommandOf(item)
  if (command === undefined) return null
  return <TierDismiss unavailable={action.unavailable} onClick={() => { action.run(command) }} />
}

/** 叉和「直接处理」里的「保留，不再提醒」发的同一条命令；很久没确认的不给。 */
function ignoreCommandOf(item: Item<'advice'>): MemoryCommand | undefined {
  if (item.type === 'stale') return undefined
  const memories = item.memories.map(m => ({ memoryId: m.id, layer: scopeOfMemory(m), base: baseOf(m) }))
  return { cmd: 'ignore-advice', type: item.type, memories }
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
 * 建议整理卡：命令结果统一交给结果卡。两条以上内容重复走 AdviceGroupCard，指向的旧记忆已不在（orphan）保留原样（说明和「打开文件」），
 * 其余单条走统一排法的 SingleAdviceCard（按建议处理、其他处理）。
 */
export function AdviceCard(props: CardProps<'advice'> & {
  /** 批量确认没做成时，留在原卡上的原因。 */
  batchNotice: string | undefined
  /** 「移到项目…」列出的已知项目，按显示顺序。 */
  projects: readonly string[]
  /** 「移到项目…」默认选中的项目（当前页面的项目）。 */
  defaultProject: string | undefined
}) {
  const { item, session, now, typeLabel, onDone, onRefused } = props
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
    if (command.cmd === 'apply-edits') onDone(tidiedOf(result, command.ops, id => item.memories.find(m => m.id === id)?.name ?? id))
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
  if (item.type === 'redundancy' && item.memories.length > 1) {
    return (
      <AdviceGroupCard
        {...props}
        action={action}
        onApplyMany={(application, behind) => {
          onBehind.current = behind
          const { ops, keep } = application
          action.run({ cmd: 'apply-edits', ops, ...(keep.length > 0 ? { keep } : {}) })
        }}
      />
    )
  }
  const [memory] = item.memories
  // 指向的旧记忆已不在（orphan）保留原样：唯一的修法是手改 frontmatter
  if (item.type !== 'orphan') {
    return <SingleAdviceCard {...props} memory={memory} action={action} />
  }
  const open = () => { void gateway.openPath(memory.filePath, 'open').then((ok) => { if (!ok) action.fail(t('pending.openFailed')) }) }
  return (
    <Card title={t(ADVICE_COPY.orphan.title)} aside={<IgnoreButton item={item} action={action} />}>
      <div className="pm-pending-advice-memories">{item.memories.map(m => <MemoryOf key={m.id} session={session} memory={m} now={now} typeLabel={typeLabel} />)}</div>
      <PlanBlock suggestion={t('pending.advice.orphan.plan')} reason={t('pending.advice.orphan.why')} />
      <div className="pm-pending-actions"><Button variant="ghost" onClick={open}>{t('pending.advice.open')}</Button></div>
      {action.feedback}
    </Card>
  )
}

/**
 * 统一排法的单条建议整理卡：一张描边记忆卡（和指令文件重复、视图给了那一句时是记忆和指令文件两栏）、建议块、卡底「按建议处理」「其他处理」。
 * 按建议处理按问题类型映射到现有动作：已过有效期、和指令文件重复 → 删除（原位确认）；很久没确认 → 仍然有效；
 * 内容过长、表述不清 → 按默认要求让模型出改写稿（对照后才应用）；放错层 → 提升为全局 / 移到项目（只有一个项目时直接移，多个先选项目）。
 * 理由：语义体检来的三类取视图带的发现说明，没有时用按类型写的固定句；已过有效期、内容过长、很久没确认按记忆自己的字段拼一句。
 * 其他处理：上面「直接处理」是这张卡上其余的直接动作，下面要求框走「让模型改」（draft-edit，要求必填）；不能交给模型时只有「直接处理」和原因。
 */
type SingleMode = 'idle' | 'auto' | 'other' | 'manual' | 'move'

function SingleAdviceCard({ item, memory, session, now, typeLabel, action, projects, defaultProject, batchNotice }: CardProps<'advice'> & {
  batchNotice: string | undefined
  memory: MemoryCardData
  action: CardAction
  projects: readonly string[]
  defaultProject: string | undefined
}) {
  const t = useT()
  const daysText = useDaysText()
  const gateway = useGateway()
  // 只读这个会话已知的模型状态：页面加载时不问
  const model = gateway.useModel(session, { shouldAsk: false })
  const [mode, setMode] = useState<SingleMode>('idle')
  /** 进入改写、其他处理那一刻的记忆：之后视图刷新也按它的版本核对。 */
  const [snapshot, setSnapshot] = useState<MemoryCardData>(memory)
  const [isAskingDelete, setAskingDelete] = useState(false)
  const scope = scopeOfMemory(memory)
  const isToProject = item.type === 'misplaced' && memory.scope === 'global'
  const modelType = isModelEditType(item.type) ? item.type : undefined
  const isModelUnavailable = model.status === 'unavailable'
  const canAsk = canHandToModel([memory], isModelUnavailable)
  const blocked = canAsk ? undefined : blockedReasonOf([memory], isModelUnavailable, t)
  const enter = (next: SingleMode) => { setSnapshot(memory); setMode(next) }
  const remove = () => { setMode('idle'); setAskingDelete(true) }
  const confirm = () => { action.run({ cmd: 'confirm', memoryId: memory.id, layer: scope }) }
  const keepQuiet: Option = { id: 'keep-quiet', text: t('pending.unified.keepQuiet'), onPick: () => { const command = ignoreCommandOf(item); setMode('idle'); if (command !== undefined) action.run(command) } }
  const project = memory.workspacePath === undefined ? undefined : projectLabel(memory.workspacePath, t)
  const onlyProject = projects.length === 1 ? projects[0] : undefined

  let plan: string
  /** 按建议处理之后会怎样：写在卡底按钮左边，展开「其他处理」等面板时随按钮一起收起。 */
  let after: string | undefined
  /** 「理由」：只写标题和建议之外的信息（日期、字数、模型的说明等），没有就不出这一行。 */
  let why: string | undefined
  let primary: { onClick: () => void; unavailable?: string | undefined } | undefined
  let options: Option[] = []
  let requests: readonly Intent[] = []
  switch (item.type) {
    case 'expired':
      plan = t('pending.unified.expired.plan')
      after = daysText('pending.unified.deleteAfter')
      why = memory.validTo === undefined ? undefined : t('pending.unified.expired.why', { date: formatCalendarDay(memory.validTo, now, t) })
      primary = { onClick: remove }
      options = [keepQuiet]
      requests = COMMON_REQUESTS.expired
      break
    case 'stale':
      plan = t('pending.unified.stale.plan')
      after = t('pending.unified.stale.after')
      why = t('pending.unified.stale.why', { date: formatDay(memory.lastConfirmedAt, now, t) })
      primary = { onClick: confirm }
      options = [{ id: 'delete', text: t('pending.unified.deleteOne'), onPick: () => { setAskingDelete(true) }, nature: 'confirm' }]
      requests = COMMON_REQUESTS.stale
      break
    case 'bloat':
    case 'unclear':
      plan = t(item.type === 'bloat' ? 'pending.unified.bloat.plan' : 'pending.unified.unclear.plan')
      after = t('pending.unified.plan.draftFirst')
      why = item.type === 'bloat'
        ? t('pending.unified.bloat.why', { n: formatNumber(memory.content.length), limit: formatNumber(BLOAT_LIMIT_CHARS) })
        : reasonOr(item.reason, t('pending.unified.unclear.why'))
      primary = { onClick: () => { enter('auto') }, unavailable: blocked }
      options = isEditable(memory) ? [{ id: 'manual', text: t('pending.unified.manualEdit'), onPick: () => { enter('manual') }, nature: 'manual' }] : []
      // 建议就是压缩、改清楚：那一项不再列进常用要求
      requests = item.type === 'bloat' ? requestsBesideSuggestion(COMMON_REQUESTS.bloat, 'compress') : requestsBesideSuggestion(COMMON_REQUESTS.unclear, 'clarify')
      break
    case 'misplaced':
      options = [keepQuiet]
      if (isToProject) {
        plan = onlyProject === undefined ? t('pending.unified.misplaced.toProjectPlanPick') : t('pending.unified.misplaced.toProjectPlan', { project: projectLabel(onlyProject, t) })
        after = t(onlyProject === undefined ? 'pending.unified.misplaced.toProjectPickAfter' : 'pending.unified.misplaced.toProjectAfter')
        why = reasonOr(item.reason, t('pending.unified.misplaced.toProjectWhy'))
        primary = {
          onClick: () => {
            if (onlyProject !== undefined) action.run({ cmd: 'move-memory', memoryId: memory.id, workspacePath: onlyProject })
            else setMode('move')
          },
        }
      } else {
        plan = t('pending.unified.misplaced.toGlobalPlan')
        after = t('pending.unified.globalAfter')
        why = reasonOr(item.reason, t('pending.unified.misplaced.toGlobalWhy', { project: project ?? '' }))
        primary = { onClick: () => { action.run({ cmd: 'promote-memory', memoryId: memory.id, layer: scope }) } }
        requests = COMMON_REQUESTS.toGlobal
      }
      break
    case 'redundancy':
      plan = t('pending.unified.redundancy.baselinePlan')
      after = daysText('pending.unified.deleteAfter')
      why = reasonOr(item.reason, t('pending.unified.redundancy.baselineWhy'))
      primary = { onClick: remove }
      options = [keepQuiet]
      requests = COMMON_REQUESTS.redundancyBaseline
      break
    default:
      plan = ''
      why = undefined
  }
  const busy = mode !== 'idle' && mode !== 'other'
  const shown = busy ? snapshot : memory
  const onOpenFail = () => { action.fail(t('pending.openFailed')) }
  // 「其他处理」里点的删除换掉面板里那一排；按建议处理的删除在卡底
  const isDeleteInPanel = mode === 'other'
  const deleteConfirm = isAskingDelete
    ? (
      <SoftDeleteConfirm
        question={isDeleteInPanel ? t('pending.unified.confirmDeleteOne') : undefined}
        onCancel={() => { setAskingDelete(false) }}
        onConfirm={() => { setAskingDelete(false); action.run({ cmd: 'forget', memoryId: memory.id, layer: scope }) }}
      />
    )
    : null
  let other: ReactNode = null
  if (mode === 'other') {
    other = canAsk
      ? (
        <ModelEditPanel
          memories={[snapshot]} base={draftOf(snapshot)} session={session} unavailable={action.unavailable}
          other={{ ask: askOf(1, t), options, requests, confirm: deleteConfirm }}
          onClose={() => { setMode('idle') }}
          onApply={(draft) => { action.run(editCommandOf(snapshot, draft)) }}
        />
      )
      : <OptionsPanel label={askOf(1, t)} options={options} confirm={deleteConfirm} note={blocked} unavailable={action.unavailable} onClose={() => { setMode('idle') }} />
  }
  return (
    <Card title={adviceTitle(item.type, item.memories.length, t)} aside={item.type === 'stale' || mode !== 'idle' ? undefined : <IgnoreButton item={item} action={action} />}>
      {item.baseline !== undefined
        ? <PairBox left={shown} missing={t('conflict.missing')} baseline={item.baseline} now={now} typeLabel={typeLabel} projectName={projectNameOf(session, t)} onOpenFail={onOpenFail} onBaselineOpenFail={onOpenFail} />
        : <SingleBox memory={shown} now={now} typeLabel={typeLabel} projectName={projectNameOf(session, t)} onOpenFail={onOpenFail} />}
      {busy ? null : <PlanBlock suggestion={plan} reason={why} />}
      {batchNotice !== undefined ? <AdviceNote label="note">{batchNotice}</AdviceNote> : null}
      {mode === 'idle' && !isAskingDelete && primary?.unavailable !== undefined ? <AdviceNote label="note">{primary.unavailable}</AdviceNote> : null}
      {mode === 'auto' && modelType !== undefined
        ? (
          <ModelEditPanel
            memories={[snapshot]} adviceType={modelType} typeTitle={adviceTitle(item.type, item.memories.length, t)} base={draftOf(snapshot)} session={session}
            unavailable={action.unavailable} isAuto
            onClose={() => { setMode('idle') }}
            onApply={(draft) => { action.run(editCommandOf(snapshot, draft)) }}
          />
        )
        : null}
      {mode === 'manual'
        ? (
          <EditPanel
            initial={draftOf(snapshot)}
            original={{ content: snapshot.content, summary: snapshot.summary, chars: snapshot.content.length }}
            isMerge={false}
            unavailable={action.unavailable}
            onCancel={() => { setMode('idle') }}
            onSave={(draft) => { action.run(editCommandOf(snapshot, draft)) }}
          />
        )
        : null}
      {mode === 'move'
        ? (
          <MovePanel
            projects={projects}
            initial={defaultProject}
            unavailable={action.unavailable}
            onCancel={() => { setMode('idle') }}
            onMove={(workspacePath) => { action.run({ cmd: 'move-memory', memoryId: memory.id, workspacePath }) }}
          />
        )
        : null}
      {other}
      {deleteConfirm !== null && !isDeleteInPanel ? <div className="pm-unified-actions">{deleteConfirm}</div> : null}
      {mode === 'idle' && !isAskingDelete
        ? <ActionRow primary={primary} onOther={canAsk || options.length > 0 ? () => { enter('other') } : undefined} unavailable={action.unavailable} note={after} />
        : null}
      {action.feedback}
    </Card>
  )
}

/** 两条合并的底稿：保留的那条（mergeKeeperIndex）正文在前、空行接另一条，名称和摘要取保留那条，标签取并集（模型没改名称、标签时沿用）。 */
type Pair = readonly [MemoryCardData, MemoryCardData]

function mergeDraft(pair: Pair): EditDraft {
  const kept = pair[mergeKeeperIndex(pair)]
  const other = pair[1 - mergeKeeperIndex(pair)]!
  return { content: `${kept.content}\n\n${other.content}`, name: kept.name, summary: kept.summary, tags: [...new Set([...kept.tags, ...other.tags])] }
}

/**
 * 三条以上内容重复时能交给「合并」的那几条：同整理所选的限制（同一作用域、不超过 MAX_BATCH_EDIT 条，按整组算），
 * 含密钥、读不到版本的不发给模型；剩下不到两条为 undefined。
 */
function mergeManyOf(memories: readonly MemoryCardData[]): MemoryCardData[] | undefined {
  if (!isOneBatch(memories)) return undefined
  const editable = memories.filter(isEditable)
  return editable.length >= 2 ? editable : undefined
}

/** 整组同一作用域、不超过 MAX_BATCH_EDIT 条（整理所选一次能接的）。 */
function isOneBatch(memories: readonly MemoryCardData[]): boolean {
  const [first, ...rest] = memories.map(scopeOfMemory)
  return memories.length <= MAX_BATCH_EDIT && first !== undefined && rest.every(s => s !== undefined && sameScope(s, first))
}

/**
 * 互相重复的几条记忆一张卡。两条时左右对照（A / B），栏里不放按钮：按建议处理是让模型合并（两段对照后才应用，合成保留的那条，另一条进最近删除）；
 * 其他处理的「直接处理」是删除 A、删除 B（原位确认），要求框写了要求直接进整理所选、开始出计划。
 * 三条以上保持整理所选的流程：「合并」在卡片里展开整理所选的三步（写要求 / 看计划 / 对照应用），要求预填「合成一条，各自独有的信息都留下」；
 * 各条的删除放在「其他处理」的「直接处理」里。应用发 apply-edits，结果卡写改写、删除几条，撤销同整理所选的撤销全部。
 */
function AdviceGroupCard({ item, session, now, typeLabel, action, onApplyMany }: CardProps<'advice'> & {
  action: CardAction
  onApplyMany: (application: BatchApplication, onBehind: (memoryIds: readonly string[]) => void) => void
}) {
  const t = useT()
  const gateway = useGateway()
  // 只读这个会话已知的模型状态：页面加载时不问
  const model = gateway.useModel(session, { shouldAsk: false })
  const isModelUnavailable = model.status === 'unavailable'
  const isPair = item.memories.length === 2
  const pair = isPair ? [item.memories[0]!, item.memories[1]!] as const : undefined
  const many = mergeManyOf(item.memories)
  // 点「合并」或写了要求那一刻能合并的几条：之后视图刷新了也按它们的版本核对（同整理所选的卡片快照）
  const [mergingMany, setMergingMany] = useState<readonly MemoryCardData[]>()
  /** 整理所选带过去的要求：「其他处理」写的要求（直接开始出计划），或三条以上「合并」的预填。 */
  const [manyRequest, setManyRequest] = useState<{ text: string; isAuto: boolean }>()
  // 点「按建议处理」那一刻的两条：之后视图刷新了也按它们预填、按它们的版本核对（同单条的修改）
  const [merging, setMerging] = useState<Pair>()
  const [isOther, setOther] = useState(false)
  /** 正在原位确认删哪一条。 */
  const [deleting, setDeleting] = useState<MemoryCardData>()
  const onOpenFail = () => { action.fail(t('pending.openFailed')) }
  // 删除只能在面板里点，面板怎么收起都把没答的确认一起清掉
  const closeOther = () => { setOther(false); setDeleting(undefined) }
  if (mergingMany !== undefined) {
    return (
      <Card title={t('pending.advice.redundancy.title')}>
        <MergeMany
          memories={mergingMany}
          latest={item.memories}
          session={session}
          request={manyRequest?.text}
          isAutoPlan={manyRequest?.isAuto === true}
          onBack={() => { setMergingMany(undefined); setManyRequest(undefined) }}
          onApply={onApplyMany}
          applyUnavailable={action.unavailable}
          applyFeedback={action.feedback}
        />
      </Card>
    )
  }
  const mergeWith = (both: Pair, draft: EditDraft) => {
    const memories = both.map(m => ({ memoryId: m.id, layer: scopeOfMemory(m), base: baseOf(m) }))
    action.run({ cmd: 'merge-memories', memories: [memories[0]!, memories[1]!], ...draft })
  }
  const nameOfMember = (m: MemoryCardData) => (isPair ? (m === item.memories[0] ? 'A' : 'B') : m.name)
  // 删除只从「其他处理」的直接处理里点：确认换掉面板里那一排
  const deleteConfirm = deleting !== undefined
    ? (
      <SoftDeleteConfirm
        question={isPair ? t('pending.unified.confirmDelete', { side: nameOfMember(deleting) }) : t('pending.unified.confirmDeleteNamed', { name: deleting.name })}
        onCancel={() => { setDeleting(undefined) }}
        onConfirm={() => { const m = deleting; setDeleting(undefined); action.run({ cmd: 'forget', memoryId: m.id, layer: scopeOfMemory(m) }) }}
      />
    )
    : undefined
  const options: Option[] = item.memories.map((m, i) => ({
    id: `delete-${m.id}`,
    text: isPair ? t(i === 0 ? 'pending.unified.deleteA' : 'pending.unified.deleteB') : t('pending.unified.deleteNamed', { name: m.name }),
    onPick: () => { setDeleting(m) },
    nature: 'confirm' as const,
  }))
  // 写要求走整理所选：要同一作用域（canHandToModel 的整理所选口径），交过去的是能整理的那几条
  const canBatch = many !== undefined && canHandToModel(many, isModelUnavailable, true)
  // 不能时写哪一条原因：两条同 canHandToModel 的说法；三条以上先看去掉含密钥、没版本的还剩不剩两条，再看模型、作用域和条数
  const batchBlocked = pair !== undefined
    ? blockedReasonOf(pair, isModelUnavailable, t, undefined, true) ?? t('pending.unified.batchBlocked')
    : isOneBatch(item.memories) && many === undefined ? t('pending.unified.tooFewEditable')
      : isModelUnavailable ? t('pending.model.unavailable') : t('pending.unified.batchBlocked')
  /** 两条时「按建议处理」（模型合并）不可点的原因。 */
  const pairBlocked = pair === undefined || canHandToModel(pair, isModelUnavailable) ? undefined : blockedReasonOf(pair, isModelUnavailable, t)
  const otherPanel = canBatch
    ? (
      <BatchRequestPanel
        session={session}
        count={many.length}
        label={askOf(item.memories.length, t)}
        options={options}
        confirm={deleteConfirm}
        // 两条时建议就是合成一条：那一项不再列进常用要求
        requests={isPair ? requestsBesideSuggestion(COMMON_REQUESTS.redundancyPair, 'merge-pair') : []}
        unavailable={action.unavailable}
        onClose={closeOther}
        onSubmit={(request) => {
          setOther(false)
          setManyRequest({ text: request, isAuto: true })
          setMergingMany(many)
        }}
      />
    )
    : (
      <OptionsPanel
        label={askOf(item.memories.length, t)}
        options={options}
        confirm={deleteConfirm}
        note={batchBlocked}
        unavailable={action.unavailable}
        onClose={closeOther}
      />
    )
  const isBusy = merging !== undefined
  return (
    <Card title={t('pending.advice.redundancy.title')} aside={isBusy || isOther ? undefined : <IgnoreButton item={item} action={action} />}>
      {pair !== undefined
        ? <PairBox left={merging?.[0] ?? pair[0]} right={merging?.[1] ?? pair[1]} missing={t('conflict.missing')} now={now} typeLabel={typeLabel} projectName={projectNameOf(session, t)} onOpenFail={onOpenFail} />
        : (
          <div className="pm-unified-pair">
            {item.memories.map(m => <SingleBox key={m.id} memory={m} now={now} typeLabel={typeLabel} projectName={projectNameOf(session, t)} onOpenFail={onOpenFail} />)}
          </div>
        )}
      {pair === undefined
        ? <AdviceNote>{t(many !== undefined ? 'pending.advice.redundancy.manyBody' : 'pending.advice.redundancy.manyBodyNoMerge')}</AdviceNote>
        : isBusy ? null : (
          <PlanBlock
            suggestion={t('pending.unified.redundancy.pairPlan')}
            reason={reasonOr(item.reason, undefined)}
          />
        )}
      {merging !== undefined
        ? (
          <ModelEditPanel
            memories={merging}
            adviceType="redundancy"
            typeTitle={t('pending.advice.redundancy.title')}
            base={mergeDraft(merging)}
            keeper={mergeKeeperIndex(merging)}
            session={session}
            unavailable={action.unavailable}
            isAuto
            onClose={() => { setMerging(undefined) }}
            onApply={(draft) => { mergeWith(merging, draft) }}
          />
        )
        : null}
      {pairBlocked !== undefined && !isBusy && !isOther ? <AdviceNote label="note">{pairBlocked}</AdviceNote> : null}
      {isOther && !isBusy ? otherPanel : null}
      {!isBusy && !isOther
        ? pair !== undefined
          ? (
            <ActionRow
              primary={{ onClick: () => { setMerging(pair) }, unavailable: pairBlocked }}
              onOther={() => { setOther(true) }}
              unavailable={action.unavailable}
              note={t('pending.unified.redundancy.pairAfter')}
            />
          )
          : (
            <div className="pm-unified-actions">
              <Button unavailable={action.unavailable} onClick={() => { setOther(true) }}>{t('pending.unified.other')}</Button>
              {many !== undefined
                ? <Button unavailable={action.unavailable} onClick={() => { setManyRequest({ text: t('pending.mergeMany.request'), isAuto: false }); setMergingMany(many) }}>{t('pending.merge')}</Button>
                : null}
            </div>
          )
        : null}
      {action.feedback}
    </Card>
  )
}

/** 三条以上的「合并」：整理所选的工作区放进卡片，要求预填；收起时焦点回到「合并」。 */
function MergeMany({ memories, latest, session, request, isAutoPlan, onBack, onApply, applyUnavailable, applyFeedback }: {
  memories: readonly MemoryCardData[]
  /** 要求框的预填。 */
  request: string | undefined
  /** 要求是在「其他处理」里写好的：展开就开始出计划。 */
  isAutoPlan: boolean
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
        initialRequest={request ?? t('pending.mergeMany.request')}
        isAutoPlan={isAutoPlan}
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

/** 按保留天数写的几句（useDaysText）：结果卡在组件里取到，传给下面几个纯函数。 */
type DaysText = ReturnType<typeof useDaysText>

function resultCopy(item: PendingItem, outcome: Outcome, t: Translate, daysText: DaysText): ResultCopy {
  if (outcome.kind === 'resolved' && item.kind === 'important-pending') return heldResultCopy(item, outcome, t, daysText)
  if (outcome.kind === 'resolved' && item.kind === 'conflict-horizontal') {
    // 来由（按模型建议 / 你直接选的）在前，去向在后
    const by = (second: string) => t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second })
    // 结果里用名称指代两条：卡片换成结果后只剩留下的那条，被删的那条已不在眼前
    const deleted = (name: string) => by(outcome.isHardDeleted ? t('conflict.purgedSide', { name }) : t('pending.result.deletedName', { name }))
    const [a, b] = [nameOf(item.left, 'A'), nameOf(item.right, 'B')]
    if (outcome.verdict === 'as-versions') {
      const versions = versionsOf(item.left, item.right, outcome.current)
      return { memory: versions?.current, chip: t('pending.result.asVersions'), body: by(versions === undefined ? daysText('pending.result.asVersionsBodyUnnamed') : daysText('pending.result.asVersionsBody', versions.names)), undoable: true }
    }
    if (outcome.verdict === 'not-conflict' || outcome.verdict === 'exception') return keptPairCopy(outcome, by, t, 'pending.result.keptPairBody')
    if (outcome.verdict === 'dismiss') return laterCopy(outcome, t, 'pending.finding.dismissedBody')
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
    if (outcome.verdict === 'dismiss') return laterCopy(outcome, t, 'pending.finding.dismissedBodyBaseline')
    return { memory: item.memory, chip: t('pending.result.keptMemory'), body: by(t(outcome.isUnrecorded ? 'pending.result.unrecordedBody' : 'pending.result.keptMemoryBody')), undoable: outcome.isUnrecorded !== true }
  }
  const finding = findingResultCopy(item, outcome, t, daysText)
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
      return { memory: moved, chip: t('pending.result.moved', { name: projectLabel(outcome.workspacePath, t) }), body: t('pending.result.movedBody'), undoable: true }
    }
    case 'kept-local': return { memory, chip: t('pending.dismiss.later'), body: t('pending.promote.keptBody'), undoable: true }
    case 'hard-deleted': return { chip: t('pending.secret.deleted'), body: t('pending.secret.deletedBody'), undoable: false }
    case 'held': return { chip: t('pending.dismiss.later'), body: t('pending.unreadable.heldBody'), undoable: false }
    case 'misreported': return { chip: t('pending.secret.misreported'), body: t('pending.secret.misreportedBody'), undoable: false }
    case 'dismissed': return { chip: t('pending.dismiss.later'), body: t('pending.result.dismissedBody'), undoable: true }
    case 'raised': return { chip: t('pending.result.raised', { budget: formatNumber(outcome.budget) }), body: t('pending.overflow.raiseHint'), undoable: false }
    case 'confirmed': return { memory, chip: t('pending.result.confirmed'), body: t('pending.result.confirmedBody'), undoable: false }
    case 'deleted': {
      // 写明删的是哪一条：内容重复的一对删了一边，标题看不出是哪条
      const name = item.kind === 'advice' ? item.memories.find(m => m.id === outcome.memoryId)?.name : undefined
      return { chip: t('pending.result.deleted'), body: name === undefined ? t('pending.result.deletedBody') : t('pending.result.deletedNamedBody', { name }), undoable: true }
    }
    case 'ignored': {
      const ignored = item.kind === 'advice' && item.memories.length > 1 ? { memories: item.memories } : { memory }
      return { ...ignored, chip: t('pending.dismiss'), body: t('pending.result.ignoredBody'), undoable: true }
    }
    case 'tidied':
      if (outcome.partial !== undefined) {
        const sep = t('library.batch.nameSep')
        const { kept, changed } = outcome.partial
        const sentences = [
          ...(kept.length > 0 ? [t('pending.result.tidiedPartialKept', { names: kept.join(sep) })] : []),
          ...(changed.length > 0 ? [t('pending.result.tidiedPartialChanged', { names: changed.join(sep) })] : []),
        ]
        return {
          chip: t('pending.result.partial'), undoable: outcome.decisionId !== undefined,
          body: sentences.length === 0 ? t('pending.result.tidiedPartialNone') : sentences.reduce((first, second) => t('conflict.twoSentences', { first, second })),
        }
      }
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
    case 'kept-default': return { memory, chip: t('pending.dismiss'), body: t('pending.globalDefault.keptBody'), undoable: true }
    case 'rule-edited':
      return {
        memory, chip: t('pending.result.ruleEdited', { file: outcome.fileName }), undoable: true,
        body: t('conflict.twoSentences', { first: t(byKeyOf(outcome.source)), second: t('pending.result.ruleEditedBody', { file: outcome.fileName }) }),
      }
    case 'resolved': throw new Error(`resolved outcome on ${item.kind}`)
    case 'edited': case 'merged': throw new Error(`${outcome.kind} outcome renders as EditedRow`)
    case 'draft-adopted': case 'draft-dismissed': throw new Error(`${outcome.kind} outcome renders as DreamDraftResult`)
    case 'switched': throw new Error('switched outcome renders as ProjectSwitchResult')
  }
}

/**
 * 「重要、等你定」处理后的结果：采纳、忽略各有一句；其余裁决按原来是哪种发现，沿用横向冲突、漏记的变化的写法。
 * 彻底删除了、结论没记下时不给撤销。
 */
function heldResultCopy(item: Item<'important-pending'>, outcome: Extract<Outcome, { kind: 'resolved' }>, t: Translate, daysText: DaysText): ResultCopy {
  const { decisionId, firstSeenAt, summary, left, right, proposal } = item
  if (outcome.verdict === 'adopt') {
    const versions = proposal?.change === 'state-change' ? versionsOf(left, right, proposal.newerId) : undefined
    // 纠错按方案改写后的样子显示（只换方案里出现的几项）
    const { targetId, ...fields } = proposal?.draft ?? { targetId: undefined }
    const target = [left, right].find(m => m !== null && m.id === targetId) ?? undefined
    const rewritten = target === undefined ? undefined : { ...target, ...fields }
    return {
      memory: versions?.current ?? rewritten, chip: t('pending.held.adopted'), undoable: true,
      body: versions !== undefined ? daysText('pending.result.asVersionsBody', versions.names) : t('pending.held.adoptedBody'),
    }
  }
  if (outcome.verdict === 'dismiss') return laterCopy(outcome, t, 'pending.finding.dismissedBody')
  const as: PendingItem = item.fromKind === 'conflict'
    ? { kind: 'conflict-horizontal', level: PENDING_LEVEL_OF_KIND['conflict-horizontal'], decisionId, firstSeenAt, summary, left, right }
    : { kind: 'missed-change', level: PENDING_LEVEL_OF_KIND['missed-change'], decisionId, firstSeenAt, summary, left, right }
  const copy = resultCopy(as, outcome, t, daysText)
  return { ...copy, undoable: copy.undoable && outcome.isHardDeleted !== true && outcome.isUnrecorded !== true }
}

/** 冲突裁成「都保留，不算冲突」、记成例外：两边都留（kept 是横向的两条、垂直的记忆和指令文件那句）；结论没记下时不给撤销。 */
function keptPairCopy(outcome: Extract<Outcome, { kind: 'resolved' }>, by: (second: string) => string, t: Translate, kept: LocaleKey): ResultCopy {
  const chip = t(outcome.verdict === 'not-conflict' ? 'pending.result.notConflict' : 'pending.result.exception')
  return outcome.isUnrecorded
    ? { chip, body: by(t('pending.result.unrecordedBody')), undoable: false }
    : { chip, body: by(t(kept)), undoable: true }
}

/** 冲突点了「暂不处理」：涉及的内容不变就不再提；结论没记下时不给撤销。 */
function laterCopy(outcome: Extract<Outcome, { kind: 'resolved' }>, t: Translate, body: LocaleKey): ResultCopy {
  return { chip: t('pending.dismiss.later'), body: t(outcome.isUnrecorded ? 'pending.result.unrecordedBody' : body), undoable: outcome.isUnrecorded !== true }
}

/** 「新的替换旧的」留作当前的那条和另一条（名称）；current 不在这一对里、或有一条已经读不到时为 undefined。 */
function versionsOf(left: MemoryCardData | null, right: MemoryCardData | null, current: string | undefined) {
  const kept = [left, right].find(m => m !== null && m.id === current) ?? undefined
  const old = kept === left ? right : left
  return kept === undefined || old === null ? undefined : { current: kept, names: { current: kept.name, old: old.name } }
}

/** 体检的四种新发现处理后的结果；不是这四种时为 undefined。 */
function findingResultCopy(item: PendingItem, outcome: Outcome, t: Translate, daysText: DaysText): ResultCopy | undefined {
  const dismissed = (chip: string): ResultCopy => ({ chip, body: t('pending.finding.dismissedBody'), undoable: true })
  if (outcome.kind === 'resolved') {
    switch (item.kind) {
      case 'missed-change':
        if (outcome.verdict === 'as-versions') {
          const versions = versionsOf(item.left, item.right, outcome.current)
          return { memory: versions?.current, chip: t('pending.result.asVersions'), body: versions === undefined ? daysText('pending.result.asVersionsBodyUnnamed') : daysText('pending.result.asVersionsBody', versions.names), undoable: true }
        }
        if (outcome.verdict === 'not-conflict') return { chip: t('pending.result.notConflict'), body: t('pending.result.keptPairBody'), undoable: true }
        return dismissed(t('pending.dismiss'))
      case 'exception': return item.baselineRef !== undefined
        ? { chip: t('pending.dismiss'), body: t('pending.finding.dismissedBodyBaseline'), undoable: true }
        : dismissed(t('pending.dismiss'))
      case 'cross-duplicate': return laterCopy(outcome, t, 'pending.finding.dismissedBody')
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
  const daysText = useDaysText()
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
  if (outcome.kind === 'edited' || outcome.kind === 'merged') return <EditedRow item={item} title={titleOf(item, t, session)} outcome={outcome} action={action} />
  const resolved = resultCopy(item, outcome, t, daysText)
  const copy = isRevertedUnrecorded ? { ...resolved, body: t('pending.ruleEdit.revertedUnrecorded'), undoable: false } : resolved
  // 融合只完成一部分时可撤的是另记的那一笔，不是冲突条目；跨项目重复按记忆提升时撤的是提升那一笔；漏记的变化走整理所选时撤的是整理那一笔
  const undoId = outcome.kind === 'plan-merged' || outcome.kind === 'plan-rewritten' || outcome.kind === 'tidied' ? outcome.decisionId
    : outcome.kind === 'promoted' && outcome.decisionId !== undefined ? outcome.decisionId
      : 'decisionId' in item ? item.decisionId : outcome.kind === 'moved' ? outcome.decisionId : undefined
  // 忽略不进账本，撤销就是取消忽略；删除进了最近删除，撤销就是恢复那一份；其余撤销按账本条目
  const undo: MemoryCommand | undefined = !copy.undoable ? undefined
    : outcome.kind === 'ignored' ? { cmd: 'unignore-advice', type: outcome.type, memoryIds: outcome.memoryIds }
    : outcome.kind === 'deleted' ? { cmd: 'restore', memoryId: outcome.memoryId, layer: outcome.scope }
    : outcome.kind === 'rule-edited' && undoId !== undefined ? { cmd: 'undo', decisionId: undoId, operationId: outcome.operationId }
    : outcome.kind === 'kept-default' && undoId !== undefined ? { cmd: 'undo', decisionId: undoId, keepId: outcome.keepId }
    : undoId !== undefined ? { cmd: 'undo', decisionId: undoId } : undefined
  return (
    <ResultShell
      title={titleOf(item, t, session)}
      result={copy.chip}
      body={copy.body}
      actions={undo !== undefined
        ? (
          <Button variant="ghost" unavailable={action.unavailable} onClick={() => { action.run(undo) }}>
            {t('pending.undo')}
          </Button>
        )
        : null}
    >
      {copy.memory ? <MemoryOf session={session} memory={copy.memory} now={now} typeLabel={typeLabel} collapsible /> : null}
      {copy.memories !== undefined
        ? <div className="pm-pending-advice-group">{copy.memories.map(m => <MemoryOf key={m.id} session={session} memory={m} now={now} typeLabel={typeLabel} collapsible />)}</div>
        : null}
      {action.feedback}
    </ResultShell>
  )
}

/**
 * 处理完的结果卡：第一行是档位图标、粗体结果、同一行接一句说明、右侧动作（撤销等），窄时自然换行；
 * 第二行是原卡标题（结果留在原位，几张连着处理完后靠它分清是哪一件），读屏名也用它；结果原来带的记忆卡跟在下面。
 */
export function ResultShell({ title, result, body, actions, children }: {
  title: string
  result: string
  body: ReactNode
  actions: ReactNode
  children?: ReactNode
}) {
  const titleId = useId()
  const isMarked = useContext(TierLevel) !== undefined
  const className = ['pm-pending-item', 'pm-pending-item--result', isMarked && 'pm-pending-item--marked'].filter(Boolean).join(' ')
  return (
    <article className={className} tabIndex={-1} aria-labelledby={titleId}>
      <div className="pm-result-row">
        <TierMark />
        <p className="pm-result-main"><strong className="pm-result-title">{result}</strong>{body}</p>
        {actions}
      </div>
      <div className="pm-pending-body">
        <h3 id={titleId} className="pm-result-subject">{title}</h3>
        {children}
      </div>
    </article>
  )
}

/** 修改、合并的结果收成一行：结果 · 名称 · 字数变化，带撤销和打开文件（打开的是写完后的那个文件）。 */
function EditedRow({ item, title, outcome, action }: {
  item: PendingItem
  title: string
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
    <ResultShell
      title={title}
      result={t(outcome.kind === 'edited' ? 'pending.result.edited' : 'pending.result.merged')}
      body={`${outcome.name} · ${t('pending.edit.count', { from: formatNumber(outcome.fromChars), to: formatNumber(outcome.toChars) })}`}
      actions={(
        <>
          {undoId !== undefined
            ? (
              <Button variant="ghost" unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'undo', decisionId: undoId }) }}>
                {t('pending.undo')}
              </Button>
            )
            : null}
          {filePath !== undefined ? <Button onClick={open}>{t('pending.advice.open')}</Button> : null}
        </>
      )}
    >
      {action.feedback}
    </ResultShell>
  )
}
