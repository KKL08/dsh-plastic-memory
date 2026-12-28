/**
 * 记忆查看里一条记忆的详情：列表原位换成它，顶上「返回列表」。从上到下是这条记忆的卡片、一层关联图（RelationGraph.tsx）、历史版本区。
 * 数据在打开时（换中心时）经 memory-detail 现取，不缓存、不进视图文件；打开期间这条被别处改了不跟着变，下次打开再取。
 * 借来的会话在两个就绪的会话之间换了不重新读：读到的是磁盘上的记忆，和借哪个会话无关。
 * 打开、换中心后焦点落在「返回列表」（原来拿着焦点的那一行、那个节点已经不在了）。
 * 历史版本区最上面一行是当前版本，下面各版新的在前，每版写时段、状态（旧版、未核实、补回）、变化原因、事实时间、出处会话，
 * 并进来的写「并入自」，没有单独留存版本的时段作为一行；点开一版经 read-version 读它的内容，连同这一版的出处。
 * 从时间线点一段进来时，那一版展开、滚到可见、高亮一次。
 * 列不全时写「部分历史读不到」，不写「没有历史版本」；点开一版读不出、已不在时如实说。文字都是服务端遮盖过的，按纯文本显示。
 * 关联图的链接来自 memory-detail，待你决定的矛盾来自待处理视图。点同一作用域的邻居以它为中心重画（onCenter）；
 * 点别的作用域的邻居切左栏范围并直接打开它的详情；点矛盾去处理视图、定位到这一条。反向查询不全时标「关联可能不全」。
 * 这一条在某个主题里时图里多一个主题节点，点了交给 onTopic（打开主题内的关系图）；在「未整理」里不画，主题索引读不到时写明。
 * 卡片和关联之间是「最近的处理」（RecentActions.tsx）：在那里撤销成功后重读一次详情，重读期间照旧显示上一次读到的。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { scopeKey, type DetailTopic, type HistoryEntry, type LinkEdge, type MemoryDetail as MemoryDetailData, type Scope, type VersionDetail } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession, type ExecutionResult } from '../gateway.ts'
import { formatDay, formatDayTime, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { readFailure, type ReasonText } from '../command/reason.ts'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import type { NavStore, RecentResult } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { RecentActions } from './RecentActions.tsx'
import { conflictNeighbours, graphNeighbours, RelationGraph, type GraphNeighbour, type GraphPick, type GraphTopic } from './RelationGraph.tsx'
import { FlashRow, revealRow, useTypeLabel } from './shared.tsx'
import { VersionSwatch } from './timeline.tsx'

/** 详情的中心：按作用域 + id 认。 */
export interface DetailCenter {
  id: string
  scope: Scope
  /** 打开时在「最近的处理」里先显示的结果行（导航目标带来的，见 NavTarget.recentResult）。 */
  recentResult?: RecentResult
  /** 打开时要定位的那一版（从时间线点一段进来的）：展开、滚到可见、高亮一次；不在历史列表里时照常打开。 */
  versionId?: string
  /** 从时间线点当前版本那一段进来的：历史版本区最上面「现行」那一行滚到可见，不高亮。 */
  isCurrentTarget?: boolean
}

type Load<T> = { kind: 'loading' } | { kind: 'ready'; data: T } | ({ kind: 'failed' } & ReasonText)

/** 读取失败的一句话：这一条不在了（gone 是说它不在的文案）、什么都没执行（会话在别处用着等），其余给服务端说的原因。 */
export function failureText(r: Extract<ExecutionResult, { ok: false }>, t: Translate, gone: LocaleKey = 'detail.gone'): ReasonText {
  const reason = readFailure(r, t)
  if (r.notRun !== undefined) return reason
  if (r.code === 'not-found') return { text: t(gone) }
  return { ...reason, text: t('detail.failed', { detail: reason.text }) }
}

/** 出处会话只露前 8 位，完整 id 在悬停提示里。 */
const shortSession = (id: string) => (id.length > 8 ? `${id.slice(0, 8)}…` : id)

export function MemoryDetail({ center, session, now, nav, onBack, onCenter, onTopic }: {
  center: DetailCenter
  session: BorrowedSession
  now: number
  nav: NavStore
  onBack: () => void
  /** 以同一作用域里的另一条为中心重画。 */
  onCenter: (next: DetailCenter) => void
  /** 点了主题节点：打开这个主题（按主题页认）内的关系图；不给时不画主题节点。 */
  onTopic?: (fileName: string) => void
}) {
  const t = useT()
  const gateway = useGateway()
  const typeLabel = useTypeLabel(session)
  const centerKey = `${scopeKey(center.scope)}\u0000${center.id}`
  /** 读到的结果连同它是哪个中心的：换中心那一帧还没读，不拿上一个中心的数据配新中心。 */
  const [loaded, setLoaded] = useState<{ key: string; load: Load<MemoryDetailData> }>()
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const hasSession = sessionId !== undefined
  /** 撤销后重读详情：换一个序号再取一次，中心不变，读到之前照旧显示上一次的。 */
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const id = sessionRef.current
    if (id === undefined) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'memory-detail', memoryId: center.id, layer: center.scope }).then((r) => {
      if (!isCurrent) return
      setLoaded({ key: centerKey, load: r.ok && r.detail !== undefined ? { kind: 'ready', data: r.detail } : { kind: 'failed', ...(r.ok ? { text: t('detail.failed', { detail: r.cmd }) } : failureText(r, t)) } })
    })
    return () => { isCurrent = false }
  }, [centerKey, hasSession, revision])
  const load: Load<MemoryDetailData> = loaded?.key === centerKey ? loaded.load : { kind: 'loading' }

  const back = <BackBar focusKey={centerKey} onBack={onBack} />
  if (load.kind !== 'ready') {
    return (
      <div className="pm-detail">
        {back}
        <p className="pm-detail-message" role="status" title={load.kind === 'failed' ? load.title : undefined}>{load.kind === 'loading' ? t('detail.loading') : load.text}</p>
      </div>
    )
  }
  const { memory, status, history, links, topic, recentActions } = load.data
  const pick = (neighbour: GraphNeighbour, how: GraphPick) => {
    const { node } = neighbour
    if (how === 'resolve') nav.update({ view: 'todo', memoryId: center.id })
    else if (node.scope === undefined) return
    else if (how === 'switch-scope') nav.update({ view: 'library', scope: node.scope, memoryId: node.id, detail: true })
    else onCenter({ id: node.id, scope: node.scope })
  }
  return (
    <div className="pm-detail">
      {back}
      <div className="pm-detail-head">
        <h3 className="pm-detail-name">{memory.name}</h3>
        {status === 'active' ? null : <Chip variant="neutral">{t(`detail.status.${status}`)}</Chip>}
      </div>
      <MemoryCard
        memory={memory}
        now={now}
        typeLabel={typeLabel(memory.type)}
        projectName={memory.workspacePath === undefined ? undefined : projectLabel(memory.workspacePath, t)}
        collapsible
      />
      <RecentActions key={`recent${centerKey}`} center={center} memoryName={memory.name} rows={recentActions ?? []} session={session} now={now} nav={nav} onReload={() => { setRevision(n => n + 1) }} />
      <LinksSection key={`links${centerKey}`} center={center} centerName={memory.name} session={session} edges={links.edges} isComplete={links.isComplete} onPick={pick} {...(onTopic === undefined ? {} : { topic, onTopic })} />
      <HistorySection key={centerKey} center={center} session={session} history={history} status={status} isExpired={memory.validTo !== undefined && memory.validTo <= now} now={now} />
    </div>
  )
}

/** 顶上的「返回列表」：focusKey 变了（打开、换中心）焦点落到它上面。主题内的关系图也用它。 */
export function BackBar({ focusKey, onBack }: { focusKey: string; onBack: () => void }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.querySelector<HTMLElement>('button')?.focus() }, [focusKey])
  return (
    <div className="pm-detail-bar" ref={ref}>
      <Button variant="ghost" onClick={onBack}><Icon name="chevronRight" size={14} className="pm-detail-back-icon" />{t('detail.back')}</Button>
    </div>
  )
}

/**
 * 关联区：一层关联图。提示写在图上面同一处：反向查询不全时「关联可能不全」，待处理视图读不出时「矛盾读不到」；
 * 链接读全、待处理视图读到了、又一条都没有时才说「还没有记下」，待处理视图还在读时先写「正在读取」。
 */
function LinksSection({ center, centerName, session, edges, isComplete, onPick, topic, onTopic }: {
  center: DetailCenter
  centerName: string
  session: BorrowedSession
  edges: readonly LinkEdge[]
  isComplete: boolean
  onPick: (neighbour: GraphNeighbour, how: GraphPick) => void
  topic?: DetailTopic | undefined
  onTopic?: (fileName: string) => void
}) {
  const t = useT()
  const titleId = useId()
  const pending = useGateway().useView(session, 'pending')
  const conflicts = pending.status === 'ready' ? conflictNeighbours(pending.data.items, center) : []
  const neighbours = graphNeighbours(edges, conflicts)
  const isPendingRead = pending.status === 'ready'
  const isPendingLoading = pending.status === 'loading' || pending.status === 'idle'
  const notes: string[] = []
  if (!isComplete) notes.push(t(neighbours.length === 0 ? 'detail.graph.partialEmpty' : 'detail.graph.partial'))
  if (!isPendingRead && !isPendingLoading) notes.push(t('detail.graph.conflictsUnreadable'))
  const graphTopic: GraphTopic | undefined = topic?.status === 'member' && onTopic !== undefined
    ? { name: topic.name, count: topic.count, onOpen: () => { onTopic(topic.fileName) } }
    : undefined
  if (notes.length === 0 && neighbours.length === 0 && graphTopic === undefined) notes.push(t(isPendingRead ? 'detail.graph.none' : 'detail.loading'))
  // 记下的关系少于两条时，主题节点是看同主题其他记忆的入口，说一句
  if (graphTopic !== undefined && neighbours.length < 2) notes.push(t('detail.graph.fewLinks'))
  if (topic?.status === 'unreadable') notes.push(t('detail.graph.topicUnreadable'))
  return (
    <section className="pm-detail-section" aria-labelledby={titleId}>
      <h4 id={titleId} className="pm-detail-title">{t('detail.graph.title')}</h4>
      {notes.map(note => <p key={note} className="pm-detail-note">{note}</p>)}
      {neighbours.length > 0 || graphTopic !== undefined
        ? <RelationGraph center={center.scope} centerName={centerName} neighbours={neighbours} onPick={onPick} {...(graphTopic === undefined ? {} : { topic: graphTopic })} />
        : null}
    </section>
  )
}

type History = MemoryDetailData['history']
type VersionAnchor = NonNullable<History['anchors']>[number]

/**
 * 历史版本区：最上面一行当前版本（不能展开），下面各版新的在前，空档作为一行排在它前后两版之间；点开一版读这一版。
 * 打开时要定位的那一版（center.versionId）展开、滚到可见、高亮一次，不在列表里就不定位；
 * 点当前版本进来的（center.isCurrentTarget）把当前版本那一行滚到可见。
 */
function HistorySection({ center, session, history, status, isExpired, now }: {
  center: DetailCenter
  session: BorrowedSession
  history: History
  status: MemoryDetailData['status']
  isExpired: boolean
  now: number
}) {
  const t = useT()
  const titleId = useId()
  const { versions, isComplete, gaps = [], currentStartedAt, anchors = [], sessionTitles = {} } = history
  const note = !isComplete ? t(versions.length === 0 ? 'detail.history.partialEmpty' : 'detail.history.partial')
    : versions.length === 0 ? t('detail.history.none') : undefined
  // 版本和空档按结束时刻新的在前排；同一刻版本在前（Array.sort 是稳定的，版本之间保持服务端的次序）
  const rows = [
    ...versions.map(v => ({ end: v.endedAt, version: v })),
    ...gaps.map(g => ({ end: g.endedAt, gap: g })),
  ].sort((a, b) => b.end - a.end || Number('gap' in a) - Number('gap' in b))
  const day = (ms: number) => formatDay(ms, now, t)
  const currentState = status !== 'active' ? t(`detail.status.${status}`) : isExpired ? t('memory.expired') : undefined
  const currentRow = useRef<HTMLLIElement>(null)
  // 当前版本那一行只在有开始时间时画；没画就不定位
  useEffect(() => { if (center.isCurrentTarget === true && currentRow.current !== null) revealRow(currentRow.current) }, [])
  return (
    <section className="pm-detail-section" aria-labelledby={titleId}>
      <h4 id={titleId} className="pm-detail-title">{t('detail.history.title')}</h4>
      {note !== undefined ? <p className="pm-detail-note">{note}</p> : null}
      <ol className="pm-history">
        {currentStartedAt !== undefined
          ? (
            <li ref={currentRow} className="pm-history-row pm-history-current">
              <span className="pm-history-head">
                <span className="pm-history-span">{t('detail.history.current', { start: day(currentStartedAt) })}</span>
                {currentState === undefined
                  ? <Chip variant="neutral"><VersionSwatch look="current" />{t('detail.history.state.current')}</Chip>
                  : <Chip variant="neutral">{currentState}</Chip>}
              </span>
              <SourceList anchors={anchors.filter(a => a.versionId === undefined)} titles={sessionTitles} now={now} isSessionShown />
            </li>
          )
          : null}
        {rows.map(row => ('gap' in row
          ? (
            <li key={`gap${row.gap.startedAt}`} className="pm-history-row pm-history-gap">
              <span className="pm-history-gap-line" aria-hidden="true" />
              {t('detail.history.gap', { start: day(row.gap.startedAt), end: day(row.gap.endedAt) })}
            </li>
          )
          : (
            <VersionRow
              key={row.version.versionId}
              center={center}
              session={session}
              version={row.version}
              anchors={anchors.filter(a => a.versionId === row.version.versionId)}
              titles={sessionTitles}
              isTarget={row.version.versionId === center.versionId}
              now={now}
            />
          )))}
      </ol>
    </section>
  )
}

/** 一版在列表里怎么标：并进来的只带「并入自」；补回的标「补回」；替换留下的标未核实；其余（含不认识的种类）标旧版。 */
function entryLook(version: HistoryEntry): 'merged' | 'recovered' | 'replaced' | 'old' {
  if (version.mergedFrom !== undefined) return 'merged'
  if (version.kind === 'recovered' || version.kind === 'replaced') return version.kind
  return 'old'
}

const isSameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

/**
 * 一版：时段（起止在同一天的带时刻；补回的写事实时间）、状态标签、变化原因、事实时间、出处会话；未核实的那一版不展开也有一句说明。
 * 点开经 read-version 读内容，连同这一版的出处；收起再点开重新读。isTarget：打开详情时要定位的那一版，挂上就展开、高亮一次，
 * 内容读到后整行再滚一次（展开后长高了）。
 */
function VersionRow({ center, session, version, anchors, titles, isTarget, now }: {
  center: DetailCenter
  session: BorrowedSession
  version: HistoryEntry
  anchors: readonly VersionAnchor[]
  titles: Readonly<Record<string, string>>
  isTarget: boolean
  now: number
}) {
  const t = useT()
  const gateway = useGateway()
  const bodyId = useId()
  const [read, setRead] = useState<Load<VersionDetail>>()
  const [isFlashing, setFlashing] = useState(isTarget)
  const isOpen = read !== undefined
  /** 每次点开、收起都换一个序号，只收最后一次点开的响应；卸载后不再写。 */
  const requestSeq = useRef(0)
  useEffect(() => () => { requestSeq.current += 1 }, [])
  const toggle = () => {
    const seq = ++requestSeq.current
    if (isOpen) { setRead(undefined); return }
    if (session.kind !== 'ready') return
    setRead({ kind: 'loading' })
    void gateway.execute(session.sessionId, { cmd: 'read-version', memoryId: center.id, layer: center.scope, versionId: version.versionId }).then((r) => {
      if (seq !== requestSeq.current) return
      setRead(r.ok && r.version !== undefined ? { kind: 'ready', data: r.version } : { kind: 'failed', ...(r.ok ? { text: t('detail.failed', { detail: r.cmd }) } : failureText(r, t)) })
    })
  }
  useEffect(() => { if (isTarget) toggle() }, [])
  const { factTime, sourceSessionId, mergedFrom } = version
  const look = entryLook(version)
  const at = (ms: number) => (isSameDay(version.startedAt, version.endedAt) ? formatDayTime(ms, now, t) : formatDay(ms, now, t))
  const span = look === 'recovered' && factTime !== undefined
    ? t('detail.history.factTime', { time: factTime })
    : t('detail.history.span', { start: at(version.startedAt), end: at(version.endedAt) })
  return (
    <FlashRow flashing={isFlashing} onFlashEnd={() => { setFlashing(false) }} className="pm-history-row" revealKey={read?.kind}>
      <button type="button" className="pm-history-toggle" aria-expanded={isOpen} aria-controls={bodyId} onClick={toggle}>
        <span className="pm-history-head">
          <span className="pm-history-span">{span}</span>
          {look === 'merged' ? null : <Chip variant="neutral">{look === 'recovered' ? null : <VersionSwatch look={look} />}{t(`detail.history.state.${look}`)}</Chip>}
          <Icon name={isOpen ? 'chevronUp' : 'chevronDown'} size={14} />
        </span>
        <span className="pm-history-reason">{version.reason !== '' ? version.reason : t('detail.history.noReason')}</span>
        {(factTime !== undefined && look !== 'recovered') || sourceSessionId !== undefined || mergedFrom !== undefined
          ? (
            <span className="pm-history-meta">
              {mergedFrom !== undefined ? <Chip variant="neutral">{t('detail.history.mergedFrom', { name: mergedFrom.name })}</Chip> : null}
              {factTime !== undefined && look !== 'recovered' ? <span>{t('detail.history.factTime', { time: factTime })}</span> : null}
              {sourceSessionId !== undefined ? <span title={sourceSessionId}>{t('detail.history.session', { id: shortSession(sourceSessionId) })}</span> : null}
            </span>
          )
          : null}
      </button>
      {look === 'replaced' ? <p className="pm-history-note">{t('detail.history.replacedNote')}</p> : null}
      {isOpen
        ? (
          <div id={bodyId} className="pm-history-body">
            {versionBody(read, t)}
            <SourceList anchors={anchors} titles={titles} now={now} />
          </div>
        )
        : null}
    </FlashRow>
  )
}

/** 出处锚的改动性质 → 文案；不认识的取值（以后的版本加的、旧锚没有的）只叫「出处」，不按它特殊处理。 */
const SOURCE_KINDS = ['create', 'corroborate', 'refine', 'correct', 'state-change', 'replace'] as const
const sourceKind = (change: string | undefined) => (SOURCE_KINDS as readonly string[]).includes(change ?? '') ? change as (typeof SOURCE_KINDS)[number] : 'other'

/**
 * 一版的出处：哪次会话（宿主给了标题写标题）、什么时候、改动性质、是不是记忆梦境补的。一个都没有时不画。
 * 别的宿主写下的写来自哪里、在这里看不到原文，不写会话。
 * isSessionShown：给不出标题时写截短的会话 id。当前版本那一行用：历史行的表头已经写着出处会话，当前行没有别处写。
 */
function SourceList({ anchors, titles, now, isSessionShown = false }: { anchors: readonly VersionAnchor[]; titles: Readonly<Record<string, string>>; now: number; isSessionShown?: boolean }) {
  const t = useT()
  if (anchors.length === 0) return null
  return (
    <ul className="pm-history-sources" aria-label={t('detail.source.title')}>
      {anchors.map((a, i) => {
        const line = t('detail.source.line', { kind: t(`detail.source.kind.${sourceKind(a.change)}`), date: formatDay(a.at, now, t) })
        const title = titles[a.session]
        const titled = a.fromHost !== undefined ? t('detail.source.otherHost', { base: line, origin: a.fromHost })
          : title !== undefined ? t('detail.source.titled', { base: line, title })
          : isSessionShown ? t('detail.source.session', { base: line, id: shortSession(a.session) }) : line
        return <li key={i} title={a.session}>{a.isDreams ? t('detail.source.dreams', { base: titled }) : titled}</li>
      })}
    </ul>
  )
}

/** 一版的内容区：读取中、读不出、没找到、读到了（名称和正文）。 */
function versionBody(read: Load<VersionDetail>, t: Translate) {
  if (read.kind === 'loading') return <p className="pm-detail-note" role="status">{t('detail.loading')}</p>
  if (read.kind === 'failed') return <p className="pm-detail-note" role="alert" title={read.title}>{read.text}</p>
  const v = read.data
  if (v.status === 'unreadable') return <p className="pm-detail-note">{t('detail.version.unreadable')}</p>
  if (v.status === 'missing') return <p className="pm-detail-note">{t(v.isComplete ? 'detail.version.missing' : 'detail.version.missingPartial')}</p>
  return (
    <>
      <p className="pm-history-version-name">{v.name}</p>
      <p className="pm-history-version-text">{v.content}</p>
    </>
  )
}

export const memoryDetailCss = `
.pm-detail { display: flex; flex-direction: column; gap: 16px; }
.pm-detail-bar { display: flex; align-items: center; }
.pm-detail-bar .pm-btn { padding-left: 6px; }
.pm-detail-back-icon { transform: rotate(180deg); }
.pm-detail-message { margin: 24px 0; text-align: center; font-size: 12px; color: var(--pm-text-2); }
.pm-detail-head { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 16px; }
.pm-detail-name { margin: 0; min-width: 0; font-size: 16px; font-weight: 600; line-height: 24px; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-detail > .pm-mc { padding: 0 16px; }
.pm-detail-section { display: flex; flex-direction: column; gap: 8px; padding: 0 16px; }
.pm-detail-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-detail-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-history { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.pm-history-row { position: relative; }
/* 分隔线画在 ::after：::before 留给直达高亮的竖条（FlashRow） */
.pm-history-row + .pm-history-row::after { content: ''; position: absolute; left: 0; right: 0; top: 0; border-top: .5px solid var(--pm-line); }
/* 高亮时底色要盖住展开按钮向两边伸出的 8px */
.pm-history-row.pm-flash { margin: 0 -8px; padding: 0 8px; border-radius: 10px; }
.pm-history-current { display: flex; flex-direction: column; gap: 2px; padding: 10px 0; }
.pm-history-head { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.pm-history-head > .pm-icon, .pm-history-head > svg { color: var(--pm-text-2); }
.pm-history-note { margin: -6px 0 0; padding: 0 0 10px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-history-gap { display: flex; align-items: center; gap: 8px; padding: 8px 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-history-gap-line { flex: none; width: 16px; height: 0; border-top: 1px dashed var(--pm-accent); }
.pm-history-sources { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-history-toggle {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; padding: 10px 8px; margin: 0 -8px; box-sizing: content-box;
  border: 0; border-radius: 10px; background: transparent; font: inherit; text-align: left; color: var(--pm-text); cursor: pointer;
}
@media (hover: hover) { .pm-history-toggle:hover { background: var(--pm-hover); } }
.pm-history-span { font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-history-reason { font-size: 13px; line-height: 1.55; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-history-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-history-body { display: flex; flex-direction: column; gap: 4px; padding: 0 0 12px; }
.pm-history-version-name { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-history-version-text {
  margin: 0; padding-left: 12px; border-left: 2px solid var(--pm-line-input);
  font-size: var(--pm-content-size); line-height: 1.6; color: var(--pm-text); white-space: pre-wrap; overflow-wrap: anywhere;
}
`
