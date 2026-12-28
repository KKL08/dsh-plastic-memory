/**
 * 「记忆查看」：选中范围里的记忆卡列表。搜索框 → 项目和全局下一行存储说明（每条一个文件 · 打开目录，不显示目录路径，免得截图露出本机目录）→ 目录问题（来自视图，
 * 不在这里重算）→ 列表。单个范围按类型分组，每组先露 3 条；「全部」跨范围按更新时间分四段，卡片上的范围名点了下钻到那个范围。
 * 行尾「修改」·「删除」（先原位确认「删除这条？ 删除 · 取消」，再软删）·「打开文件」（纯图标）；
 * 删掉的那行原位换成结果行，可撤销（发 restore）；含密钥的再确认一次彻底删除，不可恢复。别处正在处理这一条时列表上方写明没有生效。
 * 「修改」在这一行下展开两段切换的面板（同待处理卡），同一时刻只展开一个，换行前有没保存的输入先原位问；
 * 应用或保存发 edit-memory，之后行内换成新内容、高亮一次、标「已改写」，结果行可撤销（发 undo）；结果行在展开别的面板或离开后收起。
 * 含密钥或没有版本的记忆不给「修改」（同待处理卡）。
 * 行尾「详情」把列表原位换成这一条的详情（MemoryDetail.tsx），「返回列表」回来时高亮来的那一行（在关联图里换过中心也是），
 * 焦点落在那一行；那一行已经不在列表里时落在搜索框。返回的高亮只记在这一页，不写导航（「全部」范围里写了会被当成直达、切走左栏）。
 * 导航目标带 detail 时直接打开那一条的详情；详情开着时来了不带 detail 的导航目标（对话、侧栏这些入口），关掉详情、回到列表按它定位。
 * 有没保存的修改时点「详情」先原位问（同换行修改），免得面板连同写了一半的输入一起没了。
 * 项目和全局范围的搜索框右侧有「选择」：进多选后每行左侧出勾选框、行尾按钮收起，勾选的行用选中行底色；列表底部浮起操作条
 * （已选条数 · 全选当前结果 · 取消 · 处理所选…）。「处理所选…」把列表换成整理工作区（batch-edit.tsx）。「全部」范围不能多选。
 * 工作区「应用全部」发 apply-edits；成功回到列表、退出多选，顶部结果条「已整理 N 条……」带「撤销全部」（发 undo，整批一起撤），
 * 改写过的行高亮一次、标「已改写」。结果条在离开记忆查看或开始下一次整理时收起。
 * 应用中途失败、已写的没能全部退回时同样回到列表，结果条换成「只应用了其中 k 条……」，副行写明哪几条没退回、为什么，
 * 「撤销全部」只撤仍是这次写下的；应用回 stale、not-found 时留在工作区，交给它等视图换成最新内容。
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { checkupKey, MAX_BATCH_EDIT, scopeOfMemory, type LibraryView, type MemoryCard as MemoryCardData } from '../../src/gui/contract.ts'
import { useCheckupRuns, type CheckupRuns } from '../checkup/runs.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import { isInScope, samePageScope, scopeLabel, useNavTarget, type NavStore, type NavTarget, type PageScope } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { DeleteWithConfirm, SoftDeleteConfirm } from '../command/confirm.tsx'
import { hasOwnUndoText } from '../command/protocol.ts'
import { baseOf, draftOf, isEditable } from '../pending/cards.tsx'
import { EditPanel, type EditDraft } from '../pending/edit.tsx'
import { EditModes, type EditState } from '../pending/edit-modes.tsx'
import { ModelEditPanel } from '../pending/model-edit.tsx'
import { BatchEdit, toBatchItems, type BatchApplication, type BatchItem } from './batch-edit.tsx'
import { useDeletedPlaceholders } from './deleted-placeholders.ts'
import { MemoryDetail, type DetailCenter } from './MemoryDetail.tsx'
import { TopicGraph } from './TopicGraph.tsx'
import { bucketize, GROUP_PREVIEW, groupByType, MemoryGroup, RECENT_BUCKETS, recentBucketOf, useFold, type FoldMemory, type Grouping, type GroupingMemory } from './groups.tsx'
import { FlashRow, matchesQuery, SearchBox, useFlashTarget, useRowActions, useTypeLabel, ViewMessage } from './shared.tsx'
import { isUnreadableRow, searchTopicRows, topicRows, TopicOverview, useTopicGroups, type TopicRow, type UnreadableRow } from './topics.tsx'
import { TimelineView, useTimeline, type TimelinePosition } from './timeline.tsx'
import { DEFAULT_TIMELINE_FILTER, type TimelineFilter } from './timeline-model.ts'
import { SegmentedControl } from '../ui/Segmented.tsx'

function dirName(path: string): string {
  return path.replace(/[\\/][^\\/]*$/, '')
}

/** 这个作用域的目录：记忆文件都在作用域目录顶层，取任一条的所在目录；空的全局落在 `<memoryRoot>/global`。 */
function scopeDir(view: LibraryView, scope: PageScope, firstFile: string | undefined): string | undefined {
  if (scope.kind === 'all') return undefined
  if (firstFile !== undefined && firstFile !== '') return dirName(firstFile)
  return scope.kind === 'global' ? `${view.memoryRoot.replace(/[\\/]+$/, '')}/global` : undefined
}

function shortPath(path: string, root: string): string {
  const base = root.replace(/[\\/]+$/, '')
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path
}

/** 去掉句末的句号：填进后面还接着一句的文案里。 */
const withoutStop = (text: string) => text.replace(/[。.]$/, '')

function issueText(issue: LibraryView['directoryIssues'][number], root: string, t: Translate): string {
  const path = shortPath(issue.path, root)
  switch (issue.code) {
    case 'duplicate-id':
      // 在用的那份缺省时（旧视图文件）只能泛泛地说
      return issue.keptPath === undefined
        ? t('library.issue.other', { path })
        : t('library.issue.duplicate-id', { kept: shortPath(issue.keptPath, root), path })
    case 'marker-missing':
    case 'dir-unreadable':
      return t(`library.issue.${issue.code}`, { path })
    case 'reserved-keys':
      return t('library.issue.reserved-keys', { path, keys: (issue.keys ?? []).join(', ') })
    default:
      return t('library.issue.other', { path })
  }
}

/**
 * 修改后的结果行（同一时刻一条）。done：应用或保存成功，via 决定文案，before 是打开面板时的那一份、draft 是写下的稿：
 * 视图还是 before 那一版（新版本还没推来）时按 draft 画。stale：这条已被别处改过，什么都没写，行内照视图画最新内容。
 */
type EditedRow =
  | { kind: 'done'; memoryId: string; via: 'model' | 'manual'; decisionId: string | undefined; before: MemoryCardData; draft: EditDraft }
  | { kind: 'stale'; memoryId: string }

const IDLE_EDIT: EditState = { phase: 'idle', isDirty: false }

/** 整理所选的应用和撤销全部共用的命令 key（不是记忆 id）。 */
const TIDY = 'tidy'

/**
 * 整理所选应用成功后的结果条。rewritten：改写项应用时工作区里的样子（命令核对的那一版）和写下的稿，视图还是那一版时按稿画；
 * deleted：删除项那一刻的样子，视图还是那一版时先不画（新视图还没推来）。isStale：撤销全部时有记忆之后又被改过，整批没动。
 * partial：只应用了一部分（退回时写盘出错、仍是这次写下的 recorded，可撤销；退回前被别处接着改了的 unrecorded，不可撤销），
 * rewritten、deleted 只含 recorded 里的。decisionId 缺省：没有可撤销的。
 */
interface TidyResult {
  decisionId: string | undefined
  total: number
  rewritten: ReadonlyMap<string, { before: MemoryCardData; draft: EditDraft }>
  deleted: readonly MemoryCardData[]
  isStale: boolean
  /** 已经整批撤销：撤回了几条。结果条换成一句「已撤销」，不再有按钮；改写、删除清空，列表照视图画。 */
  undone?: number
  partial?: { recorded: readonly MemoryCardData[]; unrecorded: readonly MemoryCardData[] }
}

const isSameVersion = (a: MemoryCardData, b: MemoryCardData) => a.updatedAt === b.updatedAt && a.digest === b.digest

/** 打开着的详情：中心那一条、从哪一行打开的（返回列表时高亮它）；topic 给出时开着的是这个主题（主题页）内的关系图。 */
type OpenDetail = DetailCenter & { originId: string; topic?: string }

/**
 * 一个组：单个范围按主题或按类型（先露 3 条；主题组默认收起、具名主题都没有行时「未整理」展开，带一行说明），「全部」按时间段（不截断，「更早」默认收起）。
 * 主题组里可能有读不到的行；notListed 是主题里有、视图还没更新到的成员数，算进条数，组末写一行。
 * isEmpty 是此刻没有行的主题组（不在搜索时才列出）：只画标题和说明，不能展开。
 */
interface Group { key: string; title: string; sub?: string; items: TopicRow[]; notListed?: number; isOpenByDefault: boolean; truncates: boolean; latest?: number; isEmpty?: boolean }

/**
 * 整理所选的结果条：列表顶部，「已整理 N 条……」，有删除时副行说去哪找回，右侧「撤销全部」。
 * 只应用了一部分：「只应用了其中 k 条，其余没有改动」，副行点名没退回的几条和原因；没有可撤销的就不给「撤销全部」。
 * 已经整批撤销：换成一句「已撤销」，不带按钮。
 */
function TidiedBar({ result, barRef, undoUnavailable, onUndo }: {
  result: TidyResult
  /** 应用成功、撤销成功后焦点接到结果条上。 */
  barRef: RefObject<HTMLDivElement>
  undoUnavailable: string | undefined
  onUndo: (decisionId: string) => void
}) {
  const t = useT()
  const deletes = result.deleted.length
  const rewrites = result.rewritten.size
  const { partial, decisionId } = result
  const names = (memories: readonly MemoryCardData[]) => memories.map(m => m.name).join(t('library.batch.nameSep'))
  if (result.undone !== undefined) {
    return (
      <div ref={barRef} className="pm-lib-result pm-lib-tidied" tabIndex={-1}>
        <p role="status" className="pm-lib-tidied-title">{t('library.batch.undone', { n: result.undone })}</p>
      </div>
    )
  }
  const subs = result.isStale ? [t('library.batch.undoStale')] : [
    ...(partial !== undefined && partial.recorded.length > 0 ? [t('library.batch.partialKept', { names: names(partial.recorded) })] : []),
    ...(partial !== undefined && partial.unrecorded.length > 0 ? [t('library.batch.partialChanged', { names: names(partial.unrecorded) })] : []),
    ...(deletes > 0 ? [t('library.batch.doneDeleted')] : []),
  ]
  return (
    <div ref={barRef} className="pm-lib-result pm-lib-tidied" tabIndex={-1}>
      <div role="status">
        <p className="pm-lib-tidied-title">
          {partial !== undefined
            ? t('library.batch.partial', { n: partial.recorded.length + partial.unrecorded.length })
            : t('library.batch.done', { n: result.total, deletes, rewrites, kept: result.total - deletes - rewrites })}
        </p>
        {subs.map(sub => <p key={sub} className="pm-lib-result-text">{sub}</p>)}
      </div>
      {result.isStale || decisionId === undefined
        ? null
        : <Button variant="ghost" unavailable={undoUnavailable} onClick={() => { onUndo(decisionId) }}>{t('library.batch.undoAll')}</Button>}
    </div>
  )
}

/** 多选的操作条：浮在列表底部，「已选 N 条 · 全选当前结果 · 取消 · 处理所选…」。2 条起、不超过上限才能整理。 */
function SelectionBar({ count: n, barRef, onSelectAll, onCancel, onTidy }: {
  count: number
  /** 从整理工作区回到列表时焦点回「处理所选…」。 */
  barRef: RefObject<HTMLDivElement>
  onSelectAll: () => void
  onCancel: () => void
  onTidy: () => void
}) {
  const t = useT()
  const isOver = n > MAX_BATCH_EDIT
  const blocked = n < 2 ? t('library.select.tooFew') : isOver ? t('library.select.tooMany', { n, max: MAX_BATCH_EDIT }) : undefined
  return (
    <div ref={barRef} className="pm-lib-selbar" role="group" aria-label={t('library.select.bar')}>
      <p className="pm-lib-selbar-count" role="status">{isOver ? t('library.select.tooMany', { n, max: MAX_BATCH_EDIT }) : t('library.select.count', { n })}</p>
      <Button onClick={onSelectAll}>{t('library.select.all')}</Button>
      <Button variant="ghost" onClick={onCancel}>{t('library.select.cancel')}</Button>
      <Button variant="primary" unavailable={blocked} onClick={onTidy}>{t('library.select.tidy')}</Button>
    </div>
  )
}

interface LibraryTabProps {
  nav: NavStore
  scope: PageScope
  session: BorrowedSession
  /** 折叠状态：记忆页持有，这次打开期间保留；不给时用自己的一份。 */
  fold?: FoldMemory
  /** 分组方式的选择：记忆页持有，这次打开期间保留；不给时用自己的一份（默认按主题）。 */
  grouping?: GroupingMemory
  /** 体检和整理索引的状态：记忆页持有，切分组、切视图回来还在；不给时用自己的一份。 */
  runs?: CheckupRuns
  now?: number
}

export function LibraryTab(props: LibraryTabProps) {
  return props.runs !== undefined ? <LibraryBody {...props} runs={props.runs} /> : <OwnRuns {...props} />
}

function OwnRuns(props: LibraryTabProps) {
  const checkups = useGateway().useView(props.session, 'checkups')
  return <LibraryBody {...props} runs={useCheckupRuns(props.session, checkups.status === 'ready' ? checkups.data : undefined)} />
}

function LibraryBody({ nav, scope, session, fold, grouping, runs, now = Date.now() }: LibraryTabProps & { runs: CheckupRuns }) {
  const t = useT()
  const gateway = useGateway()
  const view = gateway.useView(session, 'library')
  const [query, setQuery] = useState('')
  const [ownGrouping] = useState<GroupingMemory>(() => ({ current: 'topic' }))
  const groupingMemory = grouping ?? ownGrouping
  const [chosen, setChoice] = useState<Grouping>(groupingMemory.current)
  /** 时间线是实验功能，设置里关掉时不出这一格；记着选过它的按主题列出（不改记下的选择，再打开设置又回来）。 */
  const isTimelineEnabled = gateway.useConfig()?.isTimelineEnabled !== false
  const choice: Grouping = chosen === 'timeline' && !isTimelineEnabled ? 'topic' : chosen
  /** 有没保存的输入时点了另一种分组：在分组控件原位问，记下要切到哪种。 */
  const [askingGrouping, setAskingGrouping] = useState<Grouping>()
  const groupingId = useId()
  /** 按主题只在项目和全局两个范围；「全部」照旧按时间分段。 */
  const layer = scope.kind === 'all' ? undefined : scope
  const actions = useRowActions(session)
  /** 正在修改的那条：点「修改」那一刻的样子，之后视图刷新了也按它预填、按它的版本核对（同待处理卡）。 */
  const [editing, setEditing] = useState<MemoryCardData>()
  /** 面板报来的状态：换到别的行之前看有没有没保存的输入。 */
  const panel = useRef<EditState>(IDLE_EDIT)
  /** 有没保存的输入时点了别的行的「修改」：在那一行原位问。 */
  const [asking, setAsking] = useState<string>()
  /** 有没保存的输入时点了某一行的「详情」：在那一行原位问。 */
  const [askingDetail, setAskingDetail] = useState<string>()
  const [edited, setEdited] = useState<EditedRow>()
  /** 这次打开期间改过的，标「已改写」。 */
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())
  /** 刚改完、正在高亮的那几行（整理所选一次改写多条）。 */
  const [editFlash, setEditFlash] = useState<ReadonlySet<string>>(new Set())
  /** 多选开着没有、勾了哪几条（id）。 */
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  /** 点「选择」时单条面板有没保存的输入：在「选择」原位问。 */
  const [askingSelect, setAskingSelect] = useState(false)
  /** 整理工作区：点「处理所选…」那一刻的快照，之后视图刷新不改它。 */
  const [batch, setBatch] = useState<readonly BatchItem[]>()
  /** 从工作区回到列表：焦点回「处理所选…」。 */
  const selectionBar = useRef<HTMLDivElement>(null)
  const isBackFromBatch = useRef(false)
  const [tidied, setTidied] = useState<TidyResult>()
  /** 「交给模型看」还在等时点了「返回列表」：列表上方写一句卡仍可能生成。 */
  const [isRaiseStopped, setRaiseStopped] = useState(false)
  /** 应用成功回到列表：焦点接到结果条上。 */
  const tidiedBar = useRef<HTMLDivElement>(null)
  const isTidiedNew = useRef(false)
  /** 多选操作条点「取消」：焦点回到搜索框旁的「选择」。 */
  const libBar = useRef<HTMLDivElement>(null)
  /** 不可选的勾选框念原因用的 id 前缀。 */
  const checkId = useId()
  /** 这一次渲染里展开着的组露出的行（id）。整理应用成功后只给这些行留高亮，收起的组里的行之后展开时不再突然高亮、滚过去。 */
  const drawnRows = useRef<ReadonlySet<string>>(new Set())
  const isTidyFlashNew = useRef(false)
  /**
   * 打开着的详情：中心那一条，和从哪一行打开的（返回列表时高亮它）。导航目标带 detail 时一挂载就打开（左栏范围刚切过来）；
   * 目标的范围不是这一页的范围时不接（那一页换范围后会重新挂载，由新的一页打开）。
   */
  const navTarget = useNavTarget(nav)
  const detailTarget = (target: NavTarget): OpenDetail | undefined =>
    target.detail === true && target.memoryId !== undefined && scope.kind !== 'all' && (target.scope === undefined || samePageScope(target.scope, scope))
      ? { id: target.memoryId, scope, originId: target.memoryId, ...(target.recentResult === undefined ? {} : { recentResult: target.recentResult }) }
      : undefined
  const [detail, setDetail] = useState<OpenDetail | undefined>(() => detailTarget(navTarget))
  const handledDetail = useRef<NavTarget>(navTarget)
  useEffect(() => {
    if (handledDetail.current === navTarget) return
    handledDetail.current = navTarget
    setDetail(detailTarget(navTarget))
  }, [navTarget])
  /** 从详情返回列表时来的那一行：高亮、接住焦点，同直达的目标。 */
  const [backId, setBackId] = useState<string>()
  // 详情、主题内的关系图开着时不取；回到列表时重取一次（期间可能整理过）
  const topics = useTopicGroups(session, detail === undefined && choice === 'topic' ? layer : undefined, layer === undefined ? 0 : runs.organize.stateOf(layer).revision)
  // 时间线同理：回到列表时重取一次
  const timeline = useTimeline(session, detail === undefined && choice === 'timeline' ? layer : undefined)
  // 时间线的筛选和离开时的位置放在这一层：打开详情时时间线卸载，返回后照旧
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>(DEFAULT_TIMELINE_FILTER)
  const timelineBack = useRef<TimelinePosition>()
  const deletions = gateway.useDeletions()
  const viewItems = view.status === 'ready' ? view.data.layers.filter(l => isInScope([l.layer], scope)).flatMap(l => l.items) : []
  const { items: scopeItems, hasPlaceholders, isDeleted, mark } = useDeletedPlaceholders(viewItems, scope, actions.isBusy)
  const isSearching = query.trim() !== ''
  // 整理删掉的、视图还没推来新版本的：先不画
  const tidyGone = (m: MemoryCardData) => tidied?.deleted.some(d => d.id === m.id && isSameVersion(m, d)) === true
  // 展开着面板的那一行不被搜索滤掉，免得面板连同写了一半的要求一起没了
  const items = scopeItems.filter(m => !tidyGone(m) && (matchesQuery(m, query) || m.id === editing?.id))
  // 按主题：读到了主题组才按主题画；索引读不到、命令没做成时这一次改按类型列出（不记成用户的选择），还在读时先不画列表
  const topicData = layer !== undefined && choice === 'topic' && topics.load.kind === 'ready' ? topics.load.data : undefined
  const isTopicLoading = layer !== undefined && choice === 'topic' && topics.load.kind === 'loading'
  // 时间线：读到了才画；索引读不到、命令没做成时同按主题，这一次改按类型列出
  const timelineData = layer !== undefined && choice === 'timeline' && timeline.kind === 'ready' ? timeline.data : undefined
  const isTimelineLoading = layer !== undefined && choice === 'timeline' && timeline.kind === 'loading'
  // 本页刚删掉的（整理计划里删的、彻底删除的）：主题数据重取回来之前不算成「列表里还没有」
  const isGoneHere = (id: string) => tidied?.deleted.some(d => d.id === id) === true || (layer !== undefined && deletions.of(id, layer) !== undefined)
  const allTopicRows = topicData === undefined ? undefined : topicRows(topicData.groups, scopeItems.filter(m => !tidyGone(m)), isGoneHere)
  // 不在搜索时空的具名主题也列出，和概况行的主题数对上；搜索时只列有行的组，空主题不因名字命中而列出
  const shownTopicRows = allTopicRows === undefined ? undefined
    : searchTopicRows(allTopicRows, query, editing?.id).filter(g => g.rows.length + g.notListed > 0 || (!isSearching && !g.group.isUnsorted))
  const isByTopic = shownTopicRows !== undefined
  /** 具名主题都没有行（可能列着空组，含刚升级）：「未整理」默认展开；任一具名主题有行时都默认收起。 */
  const isUnsortedOnly = allTopicRows !== undefined && allTopicRows.every(g => g.group.isUnsorted || g.rows.length + g.notListed === 0)
  /** 列表里此刻列出的卡：按主题时是各组列出的（命中主题名的组整组列出），否则是按条过滤的。 */
  const listed = shownTopicRows === undefined ? items : shownTopicRows.flatMap(g => g.rows.filter((r): r is MemoryCardData => !isUnreadableRow(r)))
  const listedRows = shownTopicRows === undefined ? items.length : shownTopicRows.reduce((n, g) => n + g.rows.length + g.notListed, 0)
  // 正在修改的那条在别处删掉了：面板随行消失，状态一起清掉
  const isEditingGone = editing !== undefined && view.status === 'ready' && !viewItems.some(m => m.id === editing.id)
  useEffect(() => {
    if (!isEditingGone) return
    panel.current = IDLE_EDIT
    setEditing(undefined)
  }, [isEditingGone])
  // 面板收起了（关掉、保存完、那条在别处没了、切分组、进多选）：各处「放弃刚写的内容？」都不再有意义，一起收起
  useEffect(() => {
    if (editing !== undefined) return
    setAsking(undefined)
    setAskingDetail(undefined)
    setAskingGrouping(undefined)
    setAskingSelect(false)
  }, [editing])
  // 彻底删除后重取主题：索引里那一行由读取时去掉
  useEffect(() => { if (actions.notice?.kind === 'purged') topics.reload() }, [actions.notice])
  // 可勾选的：视图里在、能修改的（同「修改」的规则）。别处删掉或变得不能选的，从勾选里去掉，之后回来也不再勾上
  const isViewReady = view.status === 'ready'
  const selectableKey = viewItems.filter(isEditable).map(m => m.id).join('\n')
  useEffect(() => {
    if (!isViewReady) return
    const ids = new Set(selectableKey.split('\n'))
    setSelected((prev) => {
      const next = [...prev].filter(id => ids.has(id))
      return next.length === prev.size ? prev : new Set(next)
    })
  }, [selectableKey, isViewReady])
  useEffect(() => {
    if (batch !== undefined || !isBackFromBatch.current) return
    isBackFromBatch.current = false
    selectionBar.current?.querySelector<HTMLElement>('.pm-btn--primary')?.focus()
  }, [batch])
  useEffect(() => {
    if (tidied === undefined || !isTidiedNew.current) return
    isTidiedNew.current = false
    tidiedBar.current?.focus()
  }, [tidied])
  useEffect(() => {
    if (!isTidyFlashNew.current) return
    isTidyFlashNew.current = false
    setEditFlash((prev) => {
      const next = [...prev].filter(id => drawnRows.current.has(id))
      return next.length === prev.size ? prev : new Set(next)
    })
  }, [editFlash])
  const navFlash = useFlashTarget(nav, listed.map(m => m.id))
  const flashId = backId ?? navFlash.flashId
  const revealId = backId ?? navFlash.revealId
  const targetId = backId ?? navFlash.targetId
  const clear = () => {
    setBackId(undefined)
    navFlash.clear()
  }
  // 返回时来的那一行已经不在列表里（别处删了、被搜索滤掉）：焦点落在搜索框
  const isBackGone = backId !== undefined && detail === undefined && isViewReady && !isTopicLoading && !listed.some(m => m.id === backId)
  useEffect(() => {
    if (!isBackGone) return
    setBackId(undefined)
    libBar.current?.querySelector<HTMLElement>('input[type="search"]')?.focus()
  }, [isBackGone])
  const typeLabel = useTypeLabel(session)
  const folds = useFold(fold, `library|${checkupKey(scope)}`, isSearching)
  /**
   * 应用全部：发 apply-edits；成功（含只应用了一部分）回到列表、退出多选，挂结果条，留下的改写标「已改写」、高亮一次。
   * stale、not-found：把对不上的那几条交回工作区（onBehind），由它回到写要求、等视图换成最新内容。
   */
  const applyTidy = (picked: readonly BatchItem[], application: BatchApplication, onBehind: (memoryIds: readonly string[]) => void) => {
    const { ops, keep, total } = application
    const command = { cmd: 'apply-edits', ops, ...(keep.length > 0 ? { keep } : {}) } as const
    actions.run(TIDY, command, null, (result) => {
      const memoryOf = (id: string) => picked.find(item => item.memory.id === id)!.memory
      // 只应用了一部分时只列仍是这次写下的
      const recorded = new Set(result.memoryIds ?? ops.map(op => op.memoryId))
      const rewritten = new Map(ops.flatMap(op => (op.kind === 'edit' && recorded.has(op.memoryId)
        ? [[op.memoryId, { before: memoryOf(op.memoryId), draft: { content: op.content, name: op.name, summary: op.summary, tags: op.tags } }] as const]
        : [])))
      setBatch(undefined)
      setSelecting(false)
      setSelected(new Set())
      setEdited(undefined)
      // 有删除时重取主题
      if (ops.some(op => op.kind === 'forget')) topics.reload()
      isTidiedNew.current = true
      setTidied({
        decisionId: result.decisionId, total, rewritten, isStale: false,
        deleted: ops.filter(op => op.kind === 'forget' && recorded.has(op.memoryId)).map(op => memoryOf(op.memoryId)),
        ...(result.isPartial === true ? { partial: { recorded: [...recorded].map(memoryOf), unrecorded: (result.unrecordedIds ?? []).map(memoryOf) } } : {}),
      })
      setFresh(prev => new Set([...prev, ...rewritten.keys()]))
      // 回到列表画完后，没画出来的（收起的组里、收在「展开其余」里的）去掉高亮
      isTidyFlashNew.current = true
      setEditFlash(new Set(rewritten.keys()))
    }, (failure) => {
      const ids = failure.memoryIds
      if ((failure.code !== 'stale' && failure.code !== 'not-found') || ids === undefined || ids.length === 0) return false
      onBehind(ids)
      return true
    })
  }
  if (batch !== undefined) {
    return (
      <div className="pm-lib">
        <BatchEdit
          items={batch}
          latest={isViewReady ? viewItems : undefined}
          session={session}
          onBack={(wasWaiting) => { isBackFromBatch.current = true; setRaiseStopped(wasWaiting === true); setBatch(undefined) }}
          onApply={(application, picked, onBehind) => { applyTidy(picked, application, onBehind) }}
          applyUnavailable={actions.unavailable(TIDY)}
          applyFeedback={actions.feedback(TIDY)}
          canRaiseConflict
          onOpenDecision={(decisionId) => { nav.update({ view: 'todo', decisionId, memoryId: undefined }) }}
        />
      </div>
    )
  }
  if (detail?.topic !== undefined) {
    const { topic } = detail
    return (
      <div className="pm-lib">
        <TopicGraph
          layer={detail.scope}
          fileName={topic}
          fromId={detail.originId}
          session={session}
          onBack={() => {
            setDetail(undefined)
            setBackId(detail.originId)
          }}
          onOpen={(id) => { setDetail({ id, scope: detail.scope, originId: detail.originId }) }}
        />
      </div>
    )
  }
  if (detail !== undefined) {
    return (
      <div className="pm-lib">
        <MemoryDetail
          center={detail}
          session={session}
          now={now}
          nav={nav}
          onBack={() => {
            setDetail(undefined)
            // 时间线里没有那一行可回：不留返回高亮
            if (choice !== 'timeline') setBackId(detail.originId)
          }}
          onCenter={(next) => { setDetail({ ...next, originId: detail.originId }) }}
          onTopic={(fileName) => {
            // 点主题节点是用户自己选了按主题看：记下来，返回列表时按主题分组、定位到这一条
            groupingMemory.current = 'topic'
            setChoice('topic')
            setDetail({ id: detail.id, scope: detail.scope, originId: detail.id, topic: fileName })
          }}
        />
      </div>
    )
  }
  if (view.status !== 'ready') return <ViewMessage state={view} idle={null} />

  const data = view.data
  const total = data.layers.reduce((n, l) => n + l.items.length, 0)
  const dir = scopeDir(data, scope, viewItems[0]?.filePath)
  const notice = actions.notice
  const isAll = scope.kind === 'all'
  const latestOf = (rows: readonly TopicRow[]) => {
    const times = rows.flatMap(r => (isUnreadableRow(r) ? [] : [r.updatedAt]))
    return times.length === 0 ? undefined : Math.max(...times)
  }
  const groups: Group[] = isAll
    ? bucketize([...items].sort((a, b) => b.updatedAt - a.updatedAt), RECENT_BUCKETS, m => recentBucketOf(m.updatedAt, now))
      .map(({ key, items: rows }) => ({ key: `recent:${key}`, title: t(`library.recent.${key}`), items: rows, isOpenByDefault: key !== 'older', truncates: false }))
    : shownTopicRows !== undefined
      ? shownTopicRows.map(({ group: g, rows, notListed }) => ({
        key: `topic:${g.fileName}`, title: g.isUnsorted ? t('library.topics.unsorted') : g.name, sub: g.isUnsorted ? t('library.topics.unsortedAbout') : g.about,
        items: rows, notListed, isOpenByDefault: isUnsortedOnly, truncates: true, latest: latestOf(rows), isEmpty: rows.length + notListed === 0,
      }))
      : groupByType(items, data.typeOrder, typeLabel)
        .map(({ type, items: rows }) => ({ key: `type:${type}`, title: typeLabel(type), items: rows, isOpenByDefault: true, truncates: true, latest: rows[0]!.updatedAt }))
  // 高亮播完：目标所在的组记成展开（第 4 条以后的连展开其余），免得那一行在眼前缩回去
  const endFlash = () => {
    for (const group of groups) {
      const index = group.items.findIndex(m => m.id === flashId)
      if (index >= 0) folds.remember(group.key, { isOpen: true, ...(group.truncates && index >= GROUP_PREVIEW ? { isFull: true } : {}) })
    }
    clear()
  }

  /** 打开详情：展开着的修改面板随之收起（有没保存的输入时已经先原位问过）。target：从时间线点一段进来时要定位到哪一版。 */
  const openDetail = (id: string, at: DetailCenter['scope'], target?: Pick<DetailCenter, 'versionId' | 'isCurrentTarget'>) => {
    panel.current = IDLE_EDIT
    setEditing(undefined)
    setAsking(undefined)
    setAskingDetail(undefined)
    setDetail({ id, scope: at, originId: id, ...target })
  }
  const startEdit = (memory: MemoryCardData) => {
    panel.current = IDLE_EDIT
    setAsking(undefined)
    setEdited(undefined)
    setEditing(memory)
  }
  const modify = (memory: MemoryCardData) => {
    if (editing !== undefined && editing.id !== memory.id && panel.current.isDirty) { setAsking(memory.id); return }
    startEdit(memory)
  }
  const closeEdit = (id: string) => {
    setEditing((prev) => {
      if (prev?.id !== id) return prev
      panel.current = IDLE_EDIT
      return undefined
    })
  }
  const selectable = new Set(selectableKey.split('\n'))
  const picked = viewItems.filter(m => selected.has(m.id) && selectable.has(m.id))
  const pickedIds = new Set(picked.map(m => m.id))
  const startSelect = () => {
    panel.current = IDLE_EDIT
    setEditing(undefined)
    setAsking(undefined)
    setAskingSelect(false)
    setEdited(undefined)
    setSelected(new Set())
    setSelecting(true)
  }
  /** 切分组方式：组会整个换掉，展开着的单条面板随之收起。 */
  const switchGrouping = (next: Grouping) => {
    panel.current = IDLE_EDIT
    setEditing(undefined)
    setAsking(undefined)
    setAskingDetail(undefined)
    setAskingGrouping(undefined)
    groupingMemory.current = next
    setChoice(next)
    // 时间线不能多选：进时间线时退出多选
    if (next === 'timeline') {
      setSelecting(false)
      setSelected(new Set())
    }
  }
  /** 点分组控件：面板有没保存的输入时先原位问（同换行）。 */
  const choose = (next: Grouping) => {
    if (next === choice) return
    if (editing !== undefined && panel.current.isDirty) { setAskingGrouping(next); return }
    switchGrouping(next)
  }
  /** 进多选：展开着的单条面板有没保存的输入时先原位问（同换行）。 */
  const select = () => {
    if (editing !== undefined && panel.current.isDirty) { setAskingSelect(true); return }
    startSelect()
  }
  const endSelect = () => {
    setSelecting(false)
    setSelected(new Set())
  }
  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  /** 应用（让模型改）或保存（手动改）：发 edit-memory，带打开面板时的版本；别处改过（stale）就关面板、换最新内容。 */
  const save = (before: MemoryCardData, draft: EditDraft, via: 'model' | 'manual') => {
    const command = { cmd: 'edit-memory', memoryId: before.id, layer: scopeOfMemory(before), base: baseOf(before), ...draft } as const
    actions.run(before.id, command, null, (result) => {
      closeEdit(before.id)
      setEdited({ kind: 'done', memoryId: before.id, via, decisionId: result.decisionId, before, draft })
      setFresh(prev => new Set(prev).add(before.id))
      setEditFlash(new Set([before.id]))
    }, (failure) => {
      if (failure.code !== 'stale') return false
      closeEdit(before.id)
      setEdited({ kind: 'stale', memoryId: before.id })
      return true
    })
  }
  const undoEdit = (memoryId: string, decisionId: string) => {
    actions.run(memoryId, { cmd: 'undo', decisionId }, null, () => {
      setEdited(undefined)
      setFresh((prev) => {
        const next = new Set(prev)
        next.delete(memoryId)
        return next
      })
    })
  }

  /** 撤销全部：整批一起恢复；有记忆之后又被改过（stale）整批没动，结果条写明，不再给撤销。 */
  const undoTidy = (result: TidyResult, decisionId: string) => {
    actions.run(TIDY, { cmd: 'undo', decisionId }, null, () => {
      // 撤回的可能有屏幕外的几条，按钮又随之消失：结果条原位说一句，焦点留在它上面
      isTidiedNew.current = true
      // 删掉的那几条恢复了：同应用一侧，有删除时重取主题
      if (result.deleted.length > 0) topics.reload()
      setTidied({ ...result, rewritten: new Map(), deleted: [], undone: result.rewritten.size + result.deleted.length })
      setFresh((prev) => {
        const next = new Set(prev)
        for (const id of result.rewritten.keys()) next.delete(id)
        return next
      })
    }, (failure) => {
      if (failure.code !== 'stale') return false
      // 改写的那条在最近删除里：点名它（结果条只认得这次改写的几条）
      const rewrittenName = failure.undoBlock?.reason === 'deleted' ? result.rewritten.get(failure.undoBlock.memoryId)?.draft.name : undefined
      if (rewrittenName !== undefined) return { kind: 'failed', code: 'stale', detail: t('library.batch.undoDeleted', { name: rewrittenName }), isLocalized: false }
      // 原因自带说法的（被别的记忆当作依据、有记忆读不出等）原位照写，结果条和「撤销全部」留着：挡住的原因消除后还能撤
      if (hasOwnUndoText(failure)) return false
      setTidied({ ...result, isStale: true })
      return true
    })
  }
  /** 修改面板：两段切换，两侧都按打开时的那一份预填、按它的版本核对。 */
  const editPanel = (memory: MemoryCardData) => (
    <EditModes
      onClose={() => { closeEdit(memory.id) }}
      onStateChange={(state) => { panel.current = state }}
      model={report => (
        <ModelEditPanel
          memories={[memory]}
          base={draftOf(memory)}
          session={session}
          unavailable={actions.unavailable(memory.id)}
          onClose={() => { closeEdit(memory.id) }}
          onApply={(draft) => { save(memory, draft, 'model') }}
          onStateChange={report}
        />
      )}
      manual={report => (
        <EditPanel
          initial={draftOf(memory)}
          original={{ content: memory.content, summary: memory.summary, chars: memory.content.length }}
          isMerge={false}
          unavailable={actions.unavailable(memory.id)}
          onCancel={() => { closeEdit(memory.id) }}
          onSave={(draft) => { save(memory, draft, 'manual') }}
          onStateChange={report}
        />
      )}
    />
  )

  const editedRow = (row: EditedRow) => {
    const undoId = row.kind === 'done' ? row.decisionId : undefined
    return (
      <div className="pm-lib-result">
        <p className="pm-lib-result-text">
          {t(row.kind === 'stale' ? 'library.edit.stale' : row.via === 'model' ? 'library.edit.modelDone' : 'library.edit.manualDone')}
        </p>
        {undoId !== undefined
          ? <Button variant="ghost" unavailable={actions.unavailable(row.memoryId)} onClick={() => { undoEdit(row.memoryId, undoId) }}>{t('library.undo')}</Button>
          : null}
      </div>
    )
  }

  /** 「全部」里卡片上的范围名：点了落到那个范围的记忆查看，这一条所在的组展开，滚到中间、高亮、接住焦点。 */
  const scopeLink = (memory: MemoryCardData) => {
    const own = scopeOfMemory(memory)
    if (own === undefined) return undefined
    const name = scopeLabel(own, t)
    return (
      <button
        type="button"
        className="pm-mc-item pm-lib-scope"
        aria-label={t('library.goScope', { scope: name })}
        onClick={() => { nav.update({ scope: own, memoryId: memory.id }) }}
      >
        <Icon name={own.kind === 'global' ? 'globe' : 'folder'} size={13} />
        {name}
        <span aria-hidden="true">›</span>
      </button>
    )
  }

  /**
   * 多选时行首的勾选框：含密钥、没有版本的置灰，悬停写明原因。不用原生 disabled（同 Button 的 unavailable）：
   * 读屏能念到原因（aria-describedby），点击被吞掉。
   */
  const checkbox = (memory: MemoryCardData, isPicked: boolean) => {
    const reason = memory.hasSecret === true ? t('library.select.secret') : memory.digest === undefined ? t('library.select.noVersion') : undefined
    const blocked = reason !== undefined
    const reasonId = `${checkId}-${memory.id}`
    return (
      <label className="pm-lib-check" title={reason}>
        <input
          type="checkbox"
          aria-label={t('library.select.row', { name: memory.name })}
          aria-disabled={blocked || undefined}
          aria-describedby={blocked ? reasonId : undefined}
          checked={isPicked}
          onChange={() => { if (!blocked) toggle(memory.id) }}
        />
        {blocked ? <span id={reasonId} className="pm-sr-only">{reason}</span> : null}
      </label>
    )
  }

  const row = (memory: MemoryCardData) => {
    const own = scopeOfMemory(memory)
    if (isDeleted(memory.id)) {
      return (
        <li key={memory.id} className={selecting ? 'pm-list-row pm-lib-row--selecting' : 'pm-list-row'}>
          {selecting
            ? <span className="pm-lib-check pm-lib-check--blank" aria-hidden="true"><input type="checkbox" tabIndex={-1} disabled /></span>
            : null}
          <div className="pm-row-body">
            <div className="pm-lib-gone">
              <MemoryCard
                memory={memory}
                now={now}
                typeLabel={typeLabel(memory.type)}
                hideType={!isAll && !isByTopic}
                hideScope={!isAll}
                projectName={memory.workspacePath === undefined ? undefined : projectLabel(memory.workspacePath, t)}
                collapsible={!isSearching}
              />
            </div>
            <div className="pm-lib-result">
              <p className="pm-lib-result-text">{t('library.deletedResult')}</p>
              <Button
                variant="ghost"
                unavailable={actions.unavailable(memory.id)}
                onClick={() => { actions.run(memory.id, { cmd: 'restore', memoryId: memory.id, layer: own }, null, () => { mark(memory, 'restored') }) }}
              >
                {t('library.undo')}
              </Button>
            </div>
            {actions.feedback(memory.id)}
          </div>
        </li>
      )
    }
    const isEditing = editing?.id === memory.id
    const result = edited?.memoryId === memory.id ? edited : undefined
    const tidyRewrite = tidied?.rewritten.get(memory.id)
    // 刚应用、视图还没推来新版本：先按写下的稿子画
    const shown = result?.kind === 'done' && isSameVersion(memory, result.before) ? { ...memory, ...result.draft }
      : tidyRewrite !== undefined && isSameVersion(memory, tidyRewrite.before) ? { ...memory, ...tidyRewrite.draft } : memory
    const badge = fresh.has(memory.id) ? <Chip variant="neutral">{t('library.edit.justEdited')}</Chip> : undefined
    const endRowFlash = () => {
      if (editFlash.has(memory.id)) {
        setEditFlash((prev) => {
          const next = new Set(prev)
          next.delete(memory.id)
          return next
        })
      }
      if (flashId === memory.id) endFlash()
    }
    const isPicked = selecting && pickedIds.has(memory.id)
    const className = ['pm-list-row', selecting ? 'pm-lib-row--selecting' : '', isPicked ? 'pm-lib-row--selected' : ''].filter(Boolean).join(' ')
    return (
      <FlashRow key={memory.id} className={className} flashing={flashId === memory.id || editFlash.has(memory.id)} onFlashEnd={endRowFlash} takesFocus={memory.id === targetId}>
        {selecting ? checkbox(memory, isPicked) : null}
        <div className="pm-row-body">
          {isAll
            ? <MemoryCard memory={shown} now={now} typeLabel={typeLabel(memory.type)} scopeSlot={scopeLink(memory)} badge={badge} collapsible={!isSearching} />
            // 按类型分组时组标题已经写了类型；按主题时同一组里混着不同类型，卡片上写
            : <MemoryCard memory={shown} now={now} typeLabel={typeLabel(memory.type)} hideType={!isByTopic} hideScope badge={badge} collapsible={!isSearching} />}
          {isEditing ? editPanel(editing) : null}
          {result !== undefined ? editedRow(result) : null}
          {actions.feedback(memory.id)}
        </div>
        {isEditing || selecting
          ? null
          : (
            <div className="pm-row-actions">
              {!isEditable(memory) ? null : asking === memory.id
                ? (
                  <SoftDeleteConfirm
                    question={t('library.edit.discard')}
                    confirmLabel={t('library.edit.discardConfirm')}
                    onCancel={() => { setAsking(undefined) }}
                    onConfirm={() => { startEdit(memory) }}
                  />
                )
                : <Button size="sm" unavailable={actions.unavailable(memory.id)} onClick={() => { modify(memory) }}>{t('pending.modify')}</Button>}
              {own === undefined ? null : askingDetail === memory.id
                ? (
                  <SoftDeleteConfirm
                    question={t('library.edit.discard')}
                    confirmLabel={t('library.edit.discardConfirm')}
                    onCancel={() => { setAskingDetail(undefined) }}
                    onConfirm={() => { openDetail(memory.id, own) }}
                  />
                )
                : (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (editing !== undefined && panel.current.isDirty) { setAskingDetail(memory.id); return }
                      openDetail(memory.id, own)
                    }}
                  >
                    {t('library.detail')}
                  </Button>
                )}
              <DeleteWithConfirm
                onDelete={() => {
                  // 删的是正在高亮的那一条：当作播完，所在的组记成展开，结果行和「撤销」不缩回「展开其余」里
                  if (memory.id === flashId) endFlash()
                  mark(memory, 'deleting')
                  actions.run(memory.id, { cmd: 'forget', memoryId: memory.id, layer: own }, null, () => { mark(memory, 'deleted') })
                }}
                trigger={open => <Button variant="ghost" size="sm" unavailable={actions.unavailable(memory.id)} onClick={open}>{t('library.delete')}</Button>}
              />
              <Button variant="icon" aria-label={t('library.openFile')} title={t('library.openFile')} onClick={() => { void actions.open(memory.filePath) }}>
                <Icon name="openFile" size={14} />
              </Button>
            </div>
          )}
      </FlashRow>
    )
  }

  // 下面画组时记下露出的行，提交后整理的高亮据此去掉没画出来的
  const drawn = new Set<string>()
  drawnRows.current = drawn
  const unreadableRow = (row: UnreadableRow) => (
    <li key={`unreadable:${row.id}`} className="pm-list-row pm-lib-unreadable"><p className="pm-lib-result-text">{t('library.topics.unreadableRow', { id: row.label })}</p></li>
  )
  const group = ({ key, title, sub, items: rows, notListed = 0, isOpenByDefault, truncates, latest, isEmpty = false }: Group) => {
    // 空组不参与折叠：不读不写折叠记录，之后有了行就按原来的记录（没有就默认收起）回来
    if (isEmpty) return <MemoryGroup key={key} title={title} {...(sub !== undefined ? { sub } : {})} count={0} now={now} isOpen={false} onToggle={() => {}} isStatic>{null}</MemoryGroup>
    const reveal = rows.findIndex(m => m.id === revealId)
    const isOpen = reveal >= 0 || folds.isOpen(key, isOpenByDefault)
    const isFull = !truncates || reveal >= GROUP_PREVIEW || folds.isFull(key)
    const shown = isFull ? rows : rows.slice(0, GROUP_PREVIEW)
    if (isOpen) for (const m of shown) drawn.add(m.id)
    // 直达高亮期间收起这个组：高亮一起结束，不再把组撑着
    const settle = () => { if (reveal >= 0) clear() }
    return (
      <MemoryGroup
        key={key}
        title={title}
        {...(sub !== undefined ? { sub } : {})}
        count={rows.length + notListed}
        latest={latest}
        now={now}
        isOpen={isOpen}
        onToggle={() => { settle(); folds.toggle(key, isOpen) }}
        hidden={rows.length - shown.length}
        onMore={() => { folds.remember(key, { isFull: true }) }}
        onLess={truncates && isFull && !isSearching && rows.length > GROUP_PREVIEW ? () => { settle(); folds.remember(key, { isFull: false }) } : undefined}
      >
        {shown.map(r => (isUnreadableRow(r) ? unreadableRow(r) : row(r)))}
        {notListed > 0
          ? (
            <li key="not-listed" className="pm-list-row pm-lib-unreadable">
              <p className="pm-lib-result-text">{t(notListed === 1 ? 'library.topics.notListed.one' : 'library.topics.notListed', { n: formatNumber(notListed) })}</p>
            </li>
          )
          : null}
      </MemoryGroup>
    )
  }

  const listArea = isTopicLoading || isTimelineLoading
    ? <p className="pm-tab-message" role="status">{t(isTimelineLoading ? 'library.timeline.loading' : 'library.topics.loading')}</p>
    : layer !== undefined && timelineData !== undefined
      ? (
        <TimelineView
          layer={layer}
          data={timelineData}
          now={now}
          fold={fold}
          query={query}
          cards={scopeItems}
          filter={timelineFilter}
          onFilter={setTimelineFilter}
          backPosition={timelineBack}
          onOpenDetail={(id, versionId) => { openDetail(id, layer, versionId === undefined ? { isCurrentTarget: true } : { versionId }) }}
        />
      )
      : listedRows === 0
      ? (topicData !== undefined && !topicData.isComplete && !isSearching
          // 主题接口说没读全、又一条都没列出：如实说读不全，不当成空库
          ? <EmptyState variant="daily" title={t('library.topics.emptyPartial')} />
          : total === 0 && !hasPlaceholders
            ? <EmptyState variant="first" title={t('library.empty.first.title')}>{t('library.empty.first.body')}</EmptyState>
            : viewItems.length > 0 || hasPlaceholders
              ? <EmptyState variant="daily" title={t('library.search.none')} />
              : <EmptyState variant="daily" title={t('library.empty.scope')} />)
      : (
        <>
          {isAll && !isSearching && groups.every(g => g.key === 'recent:older') ? <p className="pm-lib-quiet">{t('library.recent.quiet')}</p> : null}
          <div className="pm-memgroups">{groups.map(group)}</div>
        </>
      )

  return (
    <div className="pm-lib">
      <div ref={libBar} className="pm-lib-bar">
        <SearchBox label={t('library.search.label')} placeholder={t('library.search.placeholder')} value={query} onChange={setQuery} />
        {isAll || choice === 'timeline'
          ? null
          : askingSelect
            ? (
              <SoftDeleteConfirm
                question={t('library.edit.discard')}
                confirmLabel={t('library.edit.discardConfirm')}
                onCancel={() => { setAskingSelect(false) }}
                onConfirm={startSelect}
              />
            )
            : <Button aria-pressed={selecting} onClick={selecting ? endSelect : select}>{t(selecting ? 'library.select.done' : 'library.select')}</Button>}
        {isAll
          ? null
          : askingGrouping !== undefined
            ? (
              <SoftDeleteConfirm
                question={t('library.edit.discard')}
                confirmLabel={t('library.edit.discardConfirm')}
                onCancel={() => { setAskingGrouping(undefined) }}
                onConfirm={() => { switchGrouping(askingGrouping) }}
              />
            )
            : (
            <SegmentedControl
              id={groupingId}
              label={t('library.grouping.label')}
              value={choice}
              options={[
                { value: 'topic', label: t('library.grouping.topic') }, { value: 'type', label: t('library.grouping.type') },
                ...(isTimelineEnabled ? [{ value: 'timeline' as const, label: t('library.grouping.timeline') }] : []),
              ]}
              onChange={choose}
            />
          )}
      </div>
      {viewItems.length > 0 && dir !== undefined
        ? (
          <p className="pm-lib-storage">
            <span>{t('library.storage.oneFile')}</span>
            <i className="pm-sep" aria-hidden="true">·</i>
            <button type="button" className="pm-link" onClick={() => { void actions.open(dir) }}>{t('library.storage.openDir')}</button>
          </p>
        )
        : null}
      {data.directoryIssues.length > 0
        ? (
          <ul className="pm-lib-issues" aria-label={t('library.issues.label')}>
            {data.directoryIssues.map((issue, i) => <li key={i}>{issueText(issue, data.memoryRoot, t)}</li>)}
          </ul>
        )
        : null}
      {tidied !== undefined
        ? <TidiedBar result={tidied} barRef={tidiedBar} undoUnavailable={actions.unavailable(TIDY)} onUndo={(decisionId) => { undoTidy(tidied, decisionId) }} />
        : null}
      {tidied !== undefined ? actions.feedback(TIDY) : null}
      {notice !== undefined ? <p className="pm-notice" role="status" tabIndex={-1}>{notice.text}</p> : null}
      {isRaiseStopped ? <p className="pm-notice" role="status">{t('library.conflict.stopped')}</p> : null}
      {/* 一条记忆都没有（又都读全了）时下面是首次空态，不写一行全是 0 的概况 */}
      {layer !== undefined && topicData !== undefined && allTopicRows !== undefined && (!topicData.isComplete || allTopicRows.some(g => g.rows.length + g.notListed > 0))
        ? <TopicOverview layer={layer} data={topicData} groups={allTopicRows} session={session} now={now} runs={runs} />
        : null}
      {choice === 'topic' && topics.load.kind === 'unreadable' ? <p className="pm-notice" role="status">{t('library.topics.unreadable')}</p> : null}
      {choice === 'topic' && topics.load.kind === 'failed' ? <p className="pm-notice" role="status" title={topics.load.title}>{t('library.topics.failed', { detail: withoutStop(topics.load.text) })}</p> : null}
      {choice === 'timeline' && timeline.kind === 'unreadable' ? <p className="pm-notice" role="status">{t('library.timeline.unreadable')}</p> : null}
      {choice === 'timeline' && timeline.kind === 'failed' ? <p className="pm-notice" role="status" title={timeline.title}>{t('library.timeline.failed', { detail: withoutStop(timeline.text) })}</p> : null}
      {actions.strayFailures([...listed.map(m => m.id), TIDY])}
      {isAll ? listArea : (
        // 分组控件各选项指向的区域：读取中、空列表时也在
        <div role="tabpanel" id={`${groupingId}-${choice}-panel`} aria-labelledby={`${groupingId}-${choice}`}>{listArea}</div>
      )}
      {selecting
        ? (
          <SelectionBar
            count={picked.length}
            barRef={selectionBar}
            onSelectAll={() => { setSelected(prev => new Set([...prev, ...listed.filter(m => selectable.has(m.id)).map(m => m.id)])) }}
            onCancel={() => {
              // 操作条随之收起：焦点回到「选择」（多选期间它就是「完成」，同一个按钮）
              endSelect()
              libBar.current?.querySelector<HTMLElement>('.pm-btn[aria-pressed]')?.focus()
            }}
            onTidy={() => {
              // 开始下一次整理：上一次的结果条和应用留下的提示收起
              setTidied(undefined)
              setRaiseStopped(false)
              actions.dismiss(TIDY)
              setBatch(toBatchItems(picked))
            }}
          />
        )
        : null}
    </div>
  )
}

export const libraryTabCss = `
.pm-lib { display: flex; flex-direction: column; gap: 12px; }
.pm-lib-storage { display: flex; align-items: center; min-width: 0; margin: 0; padding: 0 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-lib-storage > span:first-child { flex-shrink: 0; white-space: nowrap; }
.pm-lib-storage .pm-link { flex-shrink: 0; font-size: 12px; }
.pm-lib-issues { margin: 0; padding: 0 16px; list-style: none; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-lib > .pm-notice { padding: 0 16px; }
.pm-lib-quiet { margin: 0; padding: 0 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-lib-scope { padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
.pm-lib-scope:hover { color: var(--pm-text); text-decoration: underline; text-underline-offset: 3px; }
.pm-lib-gone { opacity: .55; }
.pm-lib-result { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.pm-lib-result-text { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-lib-tidied { padding: 8px 8px 8px 16px; border: .5px solid var(--pm-line-card); border-radius: 10px; }
.pm-lib-tidied:focus { outline: none; }
.pm-lib-tidied:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--pm-focus); outline-offset: 0; }
.pm-lib-tidied-title { margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
/* 窄的时候搜索框保底 200px，放不下就把按钮和分组控件换到下一行 */
.pm-lib-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pm-lib-bar > .pm-search { flex: 1 1 200px; min-width: 0; }
.pm-lib-bar > .pm-segmented { flex-shrink: 0; }
.pm-lib-unreadable { padding-top: 10px; padding-bottom: 10px; }
.pm-lib-check { display: flex; align-items: center; flex-shrink: 0; height: 22px; cursor: pointer; }
.pm-lib-check input { margin: 0; accent-color: var(--pm-text); cursor: inherit; }
.pm-lib-check:has(input[aria-disabled='true']) { cursor: default; }
.pm-lib-check input[aria-disabled='true'] { opacity: .4; }
/* 刚删掉的结果行：只占勾选框那一列的位置，和别的行对齐 */
.pm-lib-check--blank { visibility: hidden; }
.pm-lib-row--selected { background: var(--pm-accent-tint); }
/* 窄宽度下行改成上下排；多选时行尾按钮收起了，勾选框仍留在卡片左边 */
@container (max-width: 500px) {
  .pm-list-row.pm-lib-row--selecting { flex-direction: row; }
}
/* 主区底部留白 48px：操作条浮在离底 16px 处。滚到底时主区的底部留白不一定算进滚动范围（内容溢出视图面板时），
   条自己带 16px 下边距，停在原位时也离底 16px，不会被顶上去压住最后一行 */
.pm-lib-selbar {
  position: sticky; bottom: -32px; z-index: 1; margin-bottom: 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 8px 8px 8px 16px; border: .5px solid var(--pm-line-card); border-radius: var(--dsw-radius-lg, 16px);
  background: var(--pm-bg-raised); box-shadow: var(--dsw-elevation-panel);
}
/* 计数至少留几个字的宽度：放不下时它单独占一行、按钮换到下一行，不被挤成一字一行 */
.pm-lib-selbar-count { flex: 1 1 6em; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
