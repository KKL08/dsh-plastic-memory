/**
 * 记忆查看「时间线」（实验）：分组切换的第三格。数据经 timeline 打开时现取，不缓存、不进视图文件，打开期间别处改了不跟着变。
 * 按主题分泳道：主题收起时只有一串标记，展开后每条记忆一条泳道；状态变化把横条切成段，疏化清掉的、合并窗口并掉的空当分别注明，
 * 补回的状态按事实时间画成虚线段，出处锚是横条上的点，记忆梦境补的画成空心点。种类靠线型、空心和文字区分，不靠颜色。
 * 默认只看变过的、最近 90 天；点一段（或段上的点）在泳道下面看那一版：历史版本经 read-version 读内容（同历史版本区），
 * 当前版照列表里的卡片写。文字都是服务端遮盖过的，按纯文本显示。三条边界写在列表下面。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { scopeKey, type MemoryCard, type Scope, type Timeline, type TimelineAnchor, type TimelineLane, type VersionDetail } from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { Switch } from '../settings/controls.tsx'
import { useGateway, type BorrowedSession, type ExecutionResult } from '../gateway.ts'
import { formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { SegmentedControl } from '../ui/Segmented.tsx'
import { MemoryGroup, type FoldMemory, useFold } from './groups.tsx'
import { failureText, versionBody, type Load } from './MemoryDetail.tsx'
import { matchesQuery } from './shared.tsx'
import {
  axisPercent, factSpan, isLaneShown, TIMELINE_RANGES, timelineAxis, topicMarks, trackMinWidth, type TimelineAxis, type TimelineFilter, type TimelineRange,
} from './timeline-model.ts'

export type ReadyTimeline = Extract<Timeline, { status: 'ready' }>

/** 时间线读到哪一步：读不出索引（unreadable）和命令没做成（failed）时，列表临时改按类型列出（同按主题）。 */
export type TimelineLoad = { kind: 'loading' } | { kind: 'ready'; data: ReadyTimeline } | { kind: 'unreadable' } | { kind: 'failed'; text: string }

function loadOf(r: ExecutionResult, t: Translate): TimelineLoad {
  if (!r.ok) return { kind: 'failed', text: r.notRun !== undefined ? t(NOT_RUN_KEYS[r.notRun]) : r.detail ?? r.code }
  if (r.timeline === undefined) return { kind: 'failed', text: r.cmd }
  return r.timeline.status === 'ready' ? { kind: 'ready', data: r.timeline } : { kind: 'unreadable' }
}

/** hook：layer 给出时取这个作用域的时间线（换了 layer 重取）；layer 为 undefined 时不取。借来的会话在两个就绪的会话之间换了不重取。 */
export function useTimeline(session: BorrowedSession, layer: Scope | undefined): TimelineLoad {
  const gateway = useGateway()
  const t = useT()
  const [loaded, setLoaded] = useState<{ key: string; load: TimelineLoad }>()
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const layerKey = layer === undefined ? undefined : scopeKey(layer)
  useEffect(() => {
    const id = sessionRef.current
    if (layer === undefined || layerKey === undefined || id === undefined) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'timeline', layer }).then((r) => { if (isCurrent) setLoaded({ key: layerKey, load: loadOf(r, t) }) })
    return () => { isCurrent = false }
  }, [layerKey, sessionId !== undefined])
  return loaded !== undefined && loaded.key === layerKey ? loaded.load : { kind: 'loading' }
}

/** 点开的那一段：当前版、某个历史版本，或补回的状态（都按版本标识认）。 */
type Picked = { laneId: string; versionId?: string; isRecovered?: boolean }

/** 锚的改动性质 → 文案；不认识的取值（以后的版本加的、旧锚没有的）只叫「出处」，不按它特殊处理。 */
const ANCHOR_KINDS = ['create', 'corroborate', 'refine', 'correct', 'state-change'] as const
const anchorKind = (change: string | undefined) => (ANCHOR_KINDS as readonly string[]).includes(change ?? '') ? change as (typeof ANCHOR_KINDS)[number] : 'other'

const DEFAULT_FILTER: TimelineFilter = { range: '90d', onlyChanged: true }

export function TimelineView({ layer, data, session, now, fold, query, cards, onOpenDetail }: {
  layer: Scope
  data: ReadyTimeline
  session: BorrowedSession
  now: number
  fold: FoldMemory | undefined
  query: string
  /** 列表视图里这个范围的卡：当前版的内容照它写，搜索按它过滤。 */
  cards: readonly MemoryCard[]
  onOpenDetail: (memoryId: string) => void
}) {
  const t = useT()
  const id = useId()
  const [filter, setFilter] = useState<TimelineFilter>(DEFAULT_FILTER)
  const [picked, setPicked] = useState<Picked>()
  const isSearching = query.trim() !== ''
  const folds = useFold(fold, `timeline|${scopeKey(layer)}`, isSearching)
  const cardOf = (memoryId: string) => cards.find(c => c.id === memoryId)
  const matches = (lane: TimelineLane) => {
    if (!isSearching) return true
    const card = cardOf(lane.id)
    return card === undefined ? lane.name.toLowerCase().includes(query.trim().toLowerCase()) : matchesQuery(card, query)
  }
  const topics = data.topics
    .map(topic => ({ topic, lanes: topic.lanes.filter(lane => isLaneShown(lane, filter, now) && matches(lane)) }))
    .filter(({ topic, lanes }) => lanes.length > 0 || topic.unreadable > 0)
  const axis = timelineAxis(topics.flatMap(g => g.lanes), now)
  const isUnsortedOnly = topics.every(g => g.topic.isUnsorted || g.lanes.length === 0)
  const toggle = (next: Picked) => {
    setPicked(prev => (prev?.laneId === next.laneId && prev.versionId === next.versionId && prev.isRecovered === next.isRecovered ? undefined : next))
  }
  const body = topics.length === 0
    ? <EmptyState variant="daily" title={t(isSearching ? 'library.search.none' : 'library.timeline.empty')} />
    : (
      <div className="pm-memgroups">
        {topics.map(({ topic, lanes }) => {
          const key = `topic:${topic.fileName}`
          const isOpen = folds.isOpen(key, isUnsortedOnly)
          const title = topic.isUnsorted ? t('library.topics.unsorted') : topic.name
          return (
            <MemoryGroup
              key={key}
              title={title}
              count={lanes.length}
              now={now}
              isOpen={isOpen}
              onToggle={() => { folds.toggle(key, isOpen) }}
              aside={<TopicMarks title={title} lanes={lanes} axis={axis} />}
            >
              {lanes.map(lane => (
                <Lane
                  key={lane.id}
                  lane={lane}
                  axis={axis}
                  now={now}
                  picked={picked?.laneId === lane.id ? picked : undefined}
                  onPick={toggle}
                >
                  {picked?.laneId === lane.id
                    ? (
                      <PickedVersion
                        layer={layer}
                        session={session}
                        lane={lane}
                        pick={picked}
                        card={cardOf(lane.id)}
                        titles={data.sessionTitles}
                        now={now}
                        onOpenDetail={() => { onOpenDetail(lane.id) }}
                      />
                    )
                    : null}
                </Lane>
              ))}
              {topic.unreadable > 0
                ? <li className="pm-list-row pm-tl-note-row"><p className="pm-lib-result-text">{t('library.timeline.unreadableRows', { n: formatNumber(topic.unreadable) })}</p></li>
                : null}
            </MemoryGroup>
          )
        })}
      </div>
    )
  return (
    <div className="pm-tl">
      <div className="pm-tl-bar">
        <Chip variant="neutral">{t('settings.experimental')}</Chip>
        <SegmentedControl
          id={`${id}-range`}
          label={t('library.timeline.range')}
          value={filter.range}
          options={TIMELINE_RANGES.map(range => ({ value: range, label: t(`library.timeline.range.${range}`) }))}
          onChange={(range: TimelineRange) => { setFilter(f => ({ ...f, range })) }}
        />
        <span className="pm-tl-changed">
          <label htmlFor={`${id}-changed`}>{t('library.timeline.onlyChanged')}</label>
          <Switch id={`${id}-changed`} checked={filter.onlyChanged} onChange={(onlyChanged) => { setFilter(f => ({ ...f, onlyChanged })) }} />
        </span>
      </div>
      <ul className="pm-tl-legend" aria-label={t('library.timeline.legend')}>
        {(['thinned', 'merged', 'recovered', 'dreams'] as const).map(kind => (
          <li key={kind}><span className={`pm-tl-key pm-tl-key--${kind}`} aria-hidden="true" />{t(`library.timeline.legend.${kind}`)}</li>
        ))}
      </ul>
      {!data.isComplete ? <p className="pm-tl-hint" role="status">{t('library.timeline.partial')}</p> : null}
      <div role="tabpanel" id={`${id}-range-${filter.range}-panel`} aria-labelledby={`${id}-range-${filter.range}`}>{body}</div>
      <ul className="pm-tl-bounds" aria-label={t('library.timeline.bounds')}>
        {(['before', 'anchors', 'titles'] as const).map(key => <li key={key}>{t(`library.timeline.bounds.${key}`)}</li>)}
      </ul>
    </div>
  )
}

/** 主题收起时的那串标记：状态变化画短竖线，出处画点，记忆梦境补的画空心点；读屏念条数。 */
function TopicMarks({ title, lanes, axis }: { title: string; lanes: readonly TimelineLane[]; axis: TimelineAxis }) {
  const t = useT()
  const marks = topicMarks(lanes)
  const changes = marks.filter(m => m.kind === 'change').length
  return (
    <div className="pm-tl-marks" role="img" aria-label={t('library.timeline.marks', { title, changes: formatNumber(changes), anchors: formatNumber(marks.length - changes) })}>
      {marks.map((m, i) => <span key={i} className={`pm-tl-mark pm-tl-mark--${m.kind}`} style={{ left: `${axisPercent(m.at, axis)}%` }} />)}
    </div>
  )
}

const pct = (n: number) => `${n}%`

/** 一条泳道：名称（历史读不全时带一句），下面一条横轴，画段、空当、补回的状态和出处的点；点开的那一版接在下面。 */
function Lane({ lane, axis, now, picked, onPick, children }: {
  lane: TimelineLane
  axis: TimelineAxis
  now: number
  picked: Picked | undefined
  onPick: (pick: Picked) => void
  children: ReactNode
}) {
  const t = useT()
  const day = (ms: number) => formatDay(ms, now, t)
  const span = (start: number, end: number) => {
    const left = axisPercent(start, axis)
    // 起点晚于终点（当前版起点晚于此刻）时不画负宽，留最小宽度
    return { left: pct(left), width: pct(Math.max(0, axisPercent(end, axis) - left)) }
  }
  const isPicked = (versionId: string | undefined, isRecovered = false) => picked !== undefined && picked.versionId === versionId && (picked.isRecovered === true) === isRecovered
  // 历史比框长时在框里横向滚动；打开和换了横轴时停在最近的一端
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = scroller.current!
    el.scrollLeft = el.scrollWidth
  }, [axis.start, axis.end])
  return (
    <li className="pm-list-row pm-tl-lane" aria-label={lane.name}>
      <div className="pm-tl-lane-head">
        <span className="pm-tl-lane-name">{lane.name}</span>
        {!lane.isHistoryComplete ? <span className="pm-tl-lane-note">{t('library.timeline.partialLane')}</span> : null}
      </div>
      <div ref={scroller} className="pm-tl-scroll">
        <div className="pm-tl-axis" style={{ minWidth: trackMinWidth(axis) }}>
          <div className="pm-tl-track">
            {lane.gaps.map(gap => {
              const label = t(`library.timeline.gap.${gap.cause}`, { start: day(gap.startedAt), end: day(gap.endedAt) })
              return <span key={`gap${gap.startedAt}`} role="img" aria-label={label} title={label} className={`pm-tl-gap pm-tl-gap--${gap.cause}`} style={span(gap.startedAt, gap.endedAt)} />
            })}
            {lane.segments.map((seg) => {
              const isCurrent = seg.versionId === undefined
              const label = isCurrent
                ? t('library.timeline.segment.current', { name: lane.name, start: day(seg.startedAt) })
                : t('library.timeline.segment', { name: lane.name, start: day(seg.startedAt), end: day(seg.endedAt!) })
              return (
                <button
                  key={seg.versionId ?? 'current'}
                  type="button"
                  className={isCurrent ? 'pm-tl-seg pm-tl-seg--current' : 'pm-tl-seg'}
                  // 当前版画到此刻：横轴因晚于此刻的时间延长时，当前版也不跟着延
                  style={span(seg.startedAt, seg.endedAt ?? now)}
                  aria-label={label}
                  title={label}
                  aria-pressed={isPicked(seg.versionId)}
                  onClick={() => { onPick({ laneId: lane.id, ...(seg.versionId !== undefined ? { versionId: seg.versionId } : {}) }) }}
                />
              )
            })}
            {lane.recovered.map((r) => {
              const fact = factSpan(r.factTime)
              const label = t('library.timeline.recovered', { time: r.factTime })
              return (
                <button
                  key={r.versionId}
                  type="button"
                  className={`pm-tl-recovered pm-tl-recovered--${fact.precision}`}
                  style={span(fact.start, fact.end)}
                  aria-label={label}
                  title={label}
                  aria-pressed={isPicked(r.versionId, true)}
                  onClick={() => { onPick({ laneId: lane.id, versionId: r.versionId, isRecovered: true }) }}
                />
              )
            })}
            {lane.anchors.map((a, i) => {
              const label = anchorLabel(a, now, t)
              return (
                <button
                  key={`a${i}`}
                  type="button"
                  className={`pm-tl-anchor${a.isDreams ? ' pm-tl-anchor--dreams' : ''}`}
                  style={{ left: pct(axisPercent(a.at, axis)) }}
                  aria-label={label}
                  title={label}
                  onClick={() => { onPick({ laneId: lane.id, ...(a.versionId !== undefined ? { versionId: a.versionId } : {}), ...(isRecoveredAnchor(lane, a) ? { isRecovered: true } : {}) }) }}
                />
              )
            })}
          </div>
          {/* 两端的日期：在滚动框里跟着横轴走；段和点的名字里已有日期，读屏不再念 */}
          <div className="pm-tl-ticks" aria-hidden="true">
            <span>{day(axis.start)}</span>
            <span>{axis.end === now ? t('library.timeline.axis.now') : day(axis.end)}</span>
          </div>
        </div>
      </div>
      {children}
    </li>
  )
}

const isRecoveredAnchor = (lane: TimelineLane, a: TimelineAnchor) => a.versionId !== undefined && lane.recovered.some(r => r.versionId === a.versionId)

function anchorLabel(a: TimelineAnchor, now: number, t: Translate): string {
  const base = t('library.timeline.anchor', { kind: t(`library.timeline.anchor.${anchorKind(a.change)}`), date: formatDay(a.at, now, t) })
  return a.isDreams ? t('library.timeline.anchor.dreams', { base }) : base
}

/**
 * 点开的那一版：时段、变化原因、事实时间、出处会话（宿主给了标题写标题，没给只写日期），再是内容。
 * 出处会话是这一版记录上的出处（同历史版本区），取这一版自己带的 source，不从去重后的点反推；
 * 响应里没有 source（旧的响应形状）时，退回归在这一版名下的点里最新的那个。历史版本和补回的状态经 read-version 读内容；当前版照列表里的卡片写，带「查看详情」。
 */
function PickedVersion({ layer, session, lane, pick, card, titles, now, onOpenDetail }: {
  layer: Scope
  session: BorrowedSession
  lane: TimelineLane
  pick: Picked
  card: MemoryCard | undefined
  titles: Readonly<Record<string, string>>
  now: number
  onOpenDetail: () => void
}) {
  const t = useT()
  const gateway = useGateway()
  const [read, setRead] = useState<Load<VersionDetail>>({ kind: 'loading' })
  const { versionId } = pick
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  useEffect(() => {
    if (versionId === undefined || sessionId === undefined) return
    let isCurrent = true
    setRead({ kind: 'loading' })
    void gateway.execute(sessionId, { cmd: 'read-version', memoryId: lane.id, layer, versionId }).then((r) => {
      if (!isCurrent) return
      setRead(r.ok && r.version !== undefined ? { kind: 'ready', data: r.version } : { kind: 'failed', text: r.ok ? t('detail.failed', { detail: r.cmd }) : failureText(r, t) })
    })
    return () => { isCurrent = false }
  }, [lane.id, versionId, sessionId !== undefined])
  const day = (ms: number) => formatDay(ms, now, t)
  const recovered = pick.isRecovered === true ? lane.recovered.find(r => r.versionId === versionId) : undefined
  const segment = recovered === undefined ? lane.segments.find(s => s.versionId === versionId) : undefined
  const source = recovered?.source ?? segment?.source ?? lane.anchors.filter(a => a.versionId === versionId).at(-1)
  const span = recovered !== undefined ? t('library.timeline.recovered', { time: recovered.factTime })
    : segment?.versionId === undefined ? t('library.timeline.picked.current', { start: day(segment!.startedAt) })
      : t('detail.history.span', { start: day(segment.startedAt), end: day(segment.endedAt!) })
  const reason = recovered?.reason ?? segment?.reason
  const factTime = recovered === undefined ? segment?.factTime : undefined
  const title = source === undefined ? undefined : titles[source.session]
  return (
    <section className="pm-tl-picked" aria-label={lane.name}>
      <p className="pm-tl-picked-span">{span}</p>
      {reason !== undefined ? <p className="pm-history-reason">{reason !== '' ? reason : t('detail.history.noReason')}</p> : null}
      {factTime !== undefined || source !== undefined
        ? (
          <p className="pm-history-meta">
            {factTime !== undefined ? <span>{t('detail.history.factTime', { time: factTime })}</span> : null}
            {source !== undefined
              ? <span title={source.session}>{title !== undefined ? t('library.timeline.session.titled', { title }) : t('library.timeline.session.dated', { date: day(source.at) })}</span>
              : null}
          </p>
        )
        : null}
      {versionId !== undefined
        ? <div className="pm-history-body">{versionBody(read, t)}</div>
        : (
          <>
            {card !== undefined ? <p className="pm-history-version-text">{card.content}</p> : null}
            <div><Button size="sm" onClick={onOpenDetail}>{t('library.timeline.openDetail')}</Button></div>
          </>
        )}
    </section>
  )
}

export const timelineCss = `
.pm-tl { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.pm-tl-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 0 0 0 16px; }
.pm-tl-changed { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-legend, .pm-tl-bounds { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0; padding: 0 16px; list-style: none; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-bounds { flex-direction: column; gap: 2px; }
.pm-tl-legend li { display: inline-flex; align-items: center; gap: 6px; }
.pm-tl-hint { margin: 0; padding: 0 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-key { display: inline-block; flex: none; width: 16px; height: 8px; box-sizing: border-box; border-radius: 2px; }
.pm-tl-key--thinned { border: 1px dashed var(--pm-text-3); }
.pm-tl-key--merged { border: 1px dotted var(--pm-text-3); }
.pm-tl-key--recovered { border: 1px dashed var(--pm-text-2); }
.pm-tl-key--dreams { width: 8px; border: 1.5px solid var(--pm-text); border-radius: 50%; background: var(--pm-bg); }
/* 收起时的那串标记：和展开后的横轴同一个比例 */
.pm-tl-marks { position: relative; height: 12px; margin: 0 12px 6px 30px; }
.pm-tl-mark { position: absolute; top: 2px; transform: translateX(-50%); }
.pm-tl-mark--change { width: 2px; height: 8px; background: var(--pm-text-2); }
.pm-tl-mark--anchor, .pm-tl-mark--dreams { top: 3px; width: 6px; height: 6px; box-sizing: border-box; border-radius: 50%; background: var(--pm-text-3); }
.pm-tl-mark--dreams { border: 1.5px solid var(--pm-text-2); background: var(--pm-bg); }
.pm-list-row.pm-tl-lane { flex-direction: column; align-items: stretch; gap: 6px; }
.pm-tl-lane-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; }
.pm-tl-lane-name { min-width: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-tl-lane-note { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/*
 * 历史长的泳道只在自己的框里横向滚动，页面不出横向滚动条。左右 6px 留给贴边的点（半径 5px）和段的最小宽度，
 * 留在框的内边距里：横轴的最小宽度 100% 按内边距以内算，放得下时框里不出滚动条（写成横轴的外边距会多出 12px）。
 */
.pm-tl-scroll { min-width: 0; padding: 0 6px; overflow-x: auto; overscroll-behavior-x: contain; }
/* 横轴：段画在中线上，点压在段上 */
.pm-tl-track { position: relative; height: 20px; }
.pm-tl-ticks { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-seg, .pm-tl-gap, .pm-tl-recovered {
  position: absolute; top: 6px; height: 8px; min-width: 4px; box-sizing: border-box; margin: 0; padding: 0; border-radius: 2px;
}
.pm-tl-seg { border: 0; background: var(--pm-line-input); cursor: pointer; }
.pm-tl-seg.pm-tl-seg--current { background: var(--pm-text-3); }
.pm-tl-gap { border: 1px dashed var(--pm-text-3); background: transparent; }
.pm-tl-gap.pm-tl-gap--merge-window { border-style: dotted; }
.pm-tl-recovered { top: 4px; height: 12px; border: 1px dashed var(--pm-text-2); background: transparent; cursor: pointer; }
/* 事实时间只到年、月的：画满那个时段，两端虚化 */
.pm-tl-recovered.pm-tl-recovered--year, .pm-tl-recovered.pm-tl-recovered--month {
  -webkit-mask-image: linear-gradient(to right, transparent, var(--pm-text) 20%, var(--pm-text) 80%, transparent);
  mask-image: linear-gradient(to right, transparent, var(--pm-text) 20%, var(--pm-text) 80%, transparent);
}
.pm-tl-anchor {
  position: absolute; top: 5px; width: 10px; height: 10px; margin: 0 0 0 -5px; padding: 0; box-sizing: border-box;
  border: 2px solid var(--pm-bg); border-radius: 50%; background: var(--pm-text); cursor: pointer;
}
.pm-tl-anchor.pm-tl-anchor--dreams { border: 2px solid var(--pm-text); background: var(--pm-bg); }
@media (hover: hover) {
  .pm-tl-seg:hover { background: var(--pm-text-2); }
  .pm-tl-recovered:hover { background: var(--pm-hover); }
}
.pm-tl-seg[aria-pressed='true'], .pm-tl-recovered[aria-pressed='true'] { outline: 2px solid var(--pm-text); outline-offset: 1px; }
.pm-tl-picked { display: flex; flex-direction: column; gap: 4px; padding: 8px 12px; border-radius: 10px; background: var(--pm-bg-block); }
.pm-tl-picked-span { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-tl-note-row { padding-top: 10px; padding-bottom: 10px; }
`

