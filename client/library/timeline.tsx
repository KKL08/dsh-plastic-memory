/**
 * 记忆查看「时间线」（实验）：分组切换的第三格。数据经 timeline 打开时现取，不缓存、不进视图文件，打开期间别处改了不跟着变。
 * 时间线只回答哪些记忆、什么时候变过、现在是哪一版；每一版的内容、出处和可信程度由详情页的历史版本列表回答。
 * 按主题分组，一条记忆一行：左边名字，右边条带；所有行共用顶上一条时间轴，历史长时整张图一起横向滚动，名字一栏不动。
 * 段只有三种：当前版本、旧版本、未核实（替换留下的），靠明度和形状区分、不靠色相，颜色都从主题色推出。
 * 空档是一条细虚线。主题收起时只画变化时刻的竖线。点一段进这条记忆的详情并定位到那一版。
 * 筛选状态由上层持有：从详情返回时范围、「只看变过的」、折叠和滚动位置都回到点进去之前。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject } from 'react'
import { scopeKey, type MemoryCard, type Scope, type Timeline, type TimelineLane, type TimelineSegment } from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { Switch } from '../settings/controls.tsx'
import { useGateway, type BorrowedSession, type ExecutionResult } from '../gateway.ts'
import { formatCalendarDay, formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import { Chip } from '../ui/Chip.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { SegmentedControl } from '../ui/Segmented.tsx'
import { MemoryGroup, type FoldMemory, useFold } from './groups.tsx'
import { matchesQuery, scrollParentOf } from './shared.tsx'
import {
  axisPercent, axisTicks, changeSummary, isLaneShown, RANGE_DAYS, TIMELINE_RANGES, timelineAxis, topicMarks, trackMinPx, type TimelineAxis, type TimelineFilter, type TimelineRange,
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

/** 一版在时间线和详情页里的画法：当前版本、旧版本、未核实（替换留下的）。 */
export type VersionLook = 'current' | 'old' | 'replaced'

/** 段的画法：当前版没有版本标识；替换留下的画未核实；其余（含不认识的种类）画旧版本。 */
export function segmentLook(segment: Pick<TimelineSegment, 'versionId' | 'kind'>): VersionLook {
  if (segment.versionId === undefined) return 'current'
  return segment.kind === 'replaced' ? 'replaced' : 'old'
}

/** 和时间线条带同画法的小样：图例和详情页的状态标签用。 */
export function VersionSwatch({ look }: { look: VersionLook }) {
  return <span className={`pm-tl-swatch pm-tl-look--${look}`} aria-hidden="true" />
}

/** 离开时间线去详情时记下的位置：页面的纵向滚动、图的横向滚动。返回时复原一次。 */
export interface TimelinePosition { top: number; left: number }

export function TimelineView({ layer, data, now, fold, query, cards, filter, onFilter, backPosition, onOpenDetail }: {
  layer: Scope
  data: ReadyTimeline
  now: number
  fold: FoldMemory | undefined
  query: string
  /** 列表视图里这个范围的卡：搜索按它过滤。 */
  cards: readonly MemoryCard[]
  filter: TimelineFilter
  onFilter: (next: TimelineFilter) => void
  /** 去详情前写下位置、回来挂载时读出复原并清空。 */
  backPosition: MutableRefObject<TimelinePosition | undefined>
  /** 点一段：打开这条记忆的详情，定位到那一版（当前版不带版本标识）。 */
  onOpenDetail: (memoryId: string, versionId: string | undefined) => void
}) {
  const t = useT()
  const id = useId()
  const chart = useRef<HTMLDivElement>(null)
  const isSearching = query.trim() !== ''
  const folds = useFold(fold, `timeline|${scopeKey(layer)}`, isSearching)
  const matches = (lane: TimelineLane) => {
    if (!isSearching) return true
    const card = cards.find(c => c.id === lane.id)
    return card === undefined ? lane.name.toLowerCase().includes(query.trim().toLowerCase()) : matchesQuery(card, query)
  }
  const topics = data.topics
    .map(topic => ({ topic, lanes: topic.lanes.filter(lane => isLaneShown(lane, filter, now) && matches(lane)) }))
    .filter(({ topic, lanes }) => lanes.length > 0 || topic.unreadable > 0)
  const shown = topics.flatMap(g => g.lanes)
  const axis = timelineAxis(shown, now)
  const ticks = axisTicks(axis)
  const isUnsortedOnly = topics.every(g => g.topic.isUnsorted || g.lanes.length === 0)
  const hasChart = topics.length > 0
  // 打开、换范围时停在最近的一端；从详情回来时复原离开前的位置（只复原这一次）
  useLayoutEffect(() => {
    const el = chart.current
    if (el === null) return
    const back = backPosition.current
    backPosition.current = undefined
    if (back === undefined) {
      el.scrollLeft = el.scrollWidth
      return
    }
    el.scrollLeft = back.left
    const page = scrollParentOf(el)
    if (page !== undefined) page.scrollTop = back.top
  }, [filter.range, hasChart])
  const open = (memoryId: string, versionId: string | undefined) => {
    const el = chart.current!
    backPosition.current = { top: scrollParentOf(el)?.scrollTop ?? 0, left: el.scrollLeft }
    onOpenDetail(memoryId, versionId)
  }
  const summary = changeSummary(shown, filter.range, now)
  // 单复数：只有一次变化用 .once，只有一条记忆用 .one（英文要分，中文同一句）
  const isOnce = summary.changes === 1
  const isOne = summary.memories === 1
  const summaryKey = filter.range === 'all'
    ? (isOnce ? 'library.timeline.summary.all.once' : isOne ? 'library.timeline.summary.all.one' : 'library.timeline.summary.all')
    : (isOnce ? 'library.timeline.summary.once' : isOne ? 'library.timeline.summary.one' : 'library.timeline.summary')
  const body = !hasChart
    ? <EmptyState variant="daily" title={t(isSearching ? 'library.search.none' : 'library.timeline.empty')} />
    : (
      <div ref={chart} className="pm-tl-chart">
        <div className="pm-tl-canvas" style={{ '--pm-tl-min': `${trackMinPx(axis)}px` } as CSSProperties}>
          <div className="pm-tl-row pm-tl-axis" aria-hidden="true">
            <span className="pm-tl-name" />
            <div className="pm-tl-track">
              {ticks.map(tick => <span key={tick} className="pm-tl-tick" style={{ left: pct(axisPercent(tick, axis)) }}>{formatCalendarDay(tick, now, t)}</span>)}
              <span className="pm-tl-tick pm-tl-tick--end">{axis.end === now ? t('library.timeline.axis.now') : formatCalendarDay(axis.end, now, t)}</span>
            </div>
          </div>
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
                  {lanes.map(lane => <Lane key={lane.id} lane={lane} axis={axis} ticks={ticks} now={now} onOpen={open} />)}
                  {topic.unreadable > 0
                    ? <li className="pm-tl-note-row"><p className="pm-lib-result-text">{t('library.timeline.unreadableRows', { n: formatNumber(topic.unreadable) })}</p></li>
                    : null}
                </MemoryGroup>
              )
            })}
          </div>
        </div>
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
          onChange={(range: TimelineRange) => { onFilter({ ...filter, range }) }}
        />
        <span className="pm-tl-changed">
          <label htmlFor={`${id}-changed`}>{t('library.timeline.onlyChanged')}</label>
          <Switch id={`${id}-changed`} checked={filter.onlyChanged} onChange={(onlyChanged) => { onFilter({ ...filter, onlyChanged }) }} />
        </span>
      </div>
      <div className="pm-tl-key">
        <p className="pm-tl-summary">
          {t(summaryKey, {
            ...(filter.range === 'all' ? {} : { days: formatNumber(RANGE_DAYS[filter.range]) }), n: formatNumber(summary.memories), changes: formatNumber(summary.changes),
          })}
        </p>
        <ul className="pm-tl-legend" aria-label={t('library.timeline.legend')}>
          {(['current', 'old', 'replaced'] as const).map(look => <li key={look}><VersionSwatch look={look} />{t(`library.timeline.legend.${look}`)}</li>)}
        </ul>
      </div>
      {!data.isComplete ? <p className="pm-tl-hint" role="status">{t('library.timeline.partial')}</p> : null}
      <div role="tabpanel" id={`${id}-range-${filter.range}-panel`} aria-labelledby={`${id}-range-${filter.range}`}>{body}</div>
      <ul className="pm-tl-bounds" aria-label={t('library.timeline.bounds')}>
        {(['gap', 'before'] as const).map(key => <li key={key}>{t(`library.timeline.bounds.${key}`)}</li>)}
      </ul>
    </div>
  )
}

const pct = (n: number) => `${n}%`

/** 主题收起时的那一行：各泳道变过的时刻画短竖线，和展开后的条带同一个比例；读屏念变化次数。 */
function TopicMarks({ title, lanes, axis }: { title: string; lanes: readonly TimelineLane[]; axis: TimelineAxis }) {
  const t = useT()
  const marks = topicMarks(lanes)
  return (
    <div className="pm-tl-row pm-tl-marks">
      <span className="pm-tl-name" />
      <div className="pm-tl-track" role="img" aria-label={t('library.timeline.marks', { title, changes: formatNumber(marks.length) })}>
        {marks.map((at, i) => <span key={i} className="pm-tl-mark" style={{ left: pct(axisPercent(at, axis)) }} />)}
      </div>
    </div>
  )
}

/**
 * 一条泳道：名字（历史读不全时带一句），条带上画段和空档；每段是一个按钮，点了进详情。各段时段可能重叠，照各自的起止画；
 * 按画出来的宽度从宽到窄往上叠，越窄越在上层：被整个包住的段、靠最小宽度画出来又紧挨着下一段的短段，都整段露在上面、点得到。
 */
function Lane({ lane, axis, ticks, now, onOpen }: {
  lane: TimelineLane
  axis: TimelineAxis
  ticks: readonly number[]
  now: number
  onOpen: (memoryId: string, versionId: string | undefined) => void
}) {
  const t = useT()
  const day = (ms: number) => formatDay(ms, now, t)
  const span = (start: number, end: number) => {
    const left = axisPercent(start, axis)
    // 起点晚于终点（当前版起点晚于此刻）时不画负宽，留最小宽度
    return { left: pct(left), width: pct(Math.max(0, axisPercent(end, axis) - left)) }
  }
  const endOf = (seg: TimelineLane['segments'][number]) => seg.endedAt ?? now
  // 横轴按显示的各段起止撑开，段不会被截；画出来的宽度跟着时长走（最小宽度只往上补），按时长比就是按画出的宽度比，不用量
  const lengthOf = (seg: TimelineLane['segments'][number]) => endOf(seg) - seg.startedAt
  const layerOf = (seg: TimelineLane['segments'][number]) => lane.segments.filter(other => lengthOf(other) > lengthOf(seg)).length
  return (
    <li className="pm-tl-row pm-tl-lane" aria-label={lane.name}>
      <span className="pm-tl-name">
        <span className="pm-tl-lane-name" title={lane.name}>{lane.name}</span>
        {!lane.isHistoryComplete ? <span className="pm-tl-lane-note">{t('library.timeline.partialLane')}</span> : null}
      </span>
      <div className="pm-tl-track">
        {ticks.map(tick => <span key={tick} className="pm-tl-grid" style={{ left: pct(axisPercent(tick, axis)) }} aria-hidden="true" />)}
        {lane.gaps.map((gap) => {
          const label = t('library.timeline.gap', { start: day(gap.startedAt), end: day(gap.endedAt) })
          return <span key={`gap${gap.startedAt}`} role="img" aria-label={label} title={label} className="pm-tl-gap" style={span(gap.startedAt, gap.endedAt)} />
        })}
        {lane.segments.map((seg) => {
          const look = segmentLook(seg)
          const layer = layerOf(seg)
          const label = t('library.timeline.segment', {
            name: lane.name,
            span: seg.endedAt === undefined
              ? t('library.timeline.segment.since', { start: day(seg.startedAt) })
              : t('library.timeline.segment.span', { start: day(seg.startedAt), end: day(seg.endedAt) }),
            state: t(`library.timeline.legend.${look}`),
          })
          return (
            <button
              key={seg.versionId ?? 'current'}
              type="button"
              className={`pm-tl-seg pm-tl-look--${look}`}
              // 当前版画到此刻：横轴因晚于此刻的时间延长时，当前版也不跟着延
              style={{ ...span(seg.startedAt, endOf(seg)), ...(layer > 0 ? { zIndex: layer } : {}) }}
              aria-label={label}
              title={label}
              onClick={() => { onOpen(lane.id, seg.versionId) }}
            />
          )
        })}
      </div>
    </li>
  )
}

export const timelineCss = `
.pm-tl { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.pm-tl-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 0 0 0 16px; }
.pm-tl-changed { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-key { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; padding: 0 16px; }
.pm-tl-summary { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-tl-legend, .pm-tl-bounds { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 0; padding: 0; list-style: none; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-tl-bounds { flex-direction: column; gap: 2px; padding: 0 16px; }
.pm-tl-legend li { display: inline-flex; align-items: center; gap: 6px; }
.pm-tl-hint { margin: 0; padding: 0 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/*
 * 三种画法：当前版本实心；旧版本浅底描边；未核实同旧版本的描边框，框里 135° 细斜纹（斜纹是图案编码，不算渐变）。
 * 颜色都从主题色推出（--pm-accent-faint、--pm-accent-hatch 定义在主题令牌里），亮暗、两种主题色共用。
 */
.pm-tl-look--current::before, .pm-tl-swatch.pm-tl-look--current { height: 10px; background: var(--pm-accent); }
.pm-tl-look--old::before, .pm-tl-swatch.pm-tl-look--old { height: 8px; border: 1px solid var(--pm-accent); background: var(--pm-accent-faint); }
.pm-tl-look--replaced::before, .pm-tl-swatch.pm-tl-look--replaced {
  height: 8px; border: 1px solid var(--pm-accent);
  background: repeating-linear-gradient(135deg, var(--pm-accent-hatch) 0 1px, var(--pm-bg) 1px 4px);
}
.pm-tl-swatch { display: inline-block; flex: none; width: 16px; box-sizing: border-box; border-radius: 3px; }
/*
 * 整张图共用一个横向滚动区：名字一栏和组标题贴左不动，顶轴跟着条带滚。
 * 条带一栏至少按天数撑开（--pm-tl-min），比框窄时撑满框；组标题的宽度取滚动框的可见宽度（容器查询单位）。
 */
.pm-tl-chart { min-width: 0; overflow-x: auto; overscroll-behavior-x: contain; container-type: inline-size; }
.pm-tl-canvas { width: max-content; min-width: 100%; }
.pm-tl-row { display: grid; grid-template-columns: 222px minmax(var(--pm-tl-min, 0px), 1fr); align-items: center; padding-right: 16px; }
.pm-tl-name {
  position: sticky; left: 0; z-index: 1; align-self: stretch; display: flex; flex-direction: column; justify-content: center;
  min-width: 0; padding: 0 12px 0 30px; background: var(--pm-bg);
}
.pm-tl-lane-name { font-size: 13px; line-height: 1.5; color: var(--pm-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pm-tl-lane-note { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pm-tl-chart .pm-memgroup-heading, .pm-tl-note-row { position: sticky; left: 0; width: 100cqw; }
.pm-tl-note-row { padding: 6px 16px 6px 30px; list-style: none; }
/* 条带自成一层：被包住的段往上叠时，滚动中也不会盖过贴左的名字栏 */
.pm-tl-track { position: relative; height: 20px; isolation: isolate; }
.pm-tl-lane { min-height: 32px; }
.pm-tl-axis .pm-tl-track { height: 18px; }
.pm-tl-tick { position: absolute; top: 0; transform: translateX(-50%); font-size: 11px; line-height: 18px; color: var(--pm-text-2); white-space: nowrap; }
.pm-tl-tick--end { right: 0; transform: none; }
.pm-tl-grid { position: absolute; top: -6px; bottom: -6px; width: 0; border-left: .5px solid var(--pm-line); }
/* 收起时的竖线：和展开后的条带同一个比例 */
.pm-tl-marks { margin-bottom: 6px; }
.pm-tl-marks .pm-tl-track { height: 12px; }
.pm-tl-mark { position: absolute; top: 2px; width: 2px; height: 8px; margin-left: -1px; border-radius: 1px; background: var(--pm-accent); }
/* 空档：半高处一条细虚线 */
.pm-tl-gap { position: absolute; top: 50%; height: 0; border-top: 1px dashed var(--pm-accent); }
/* 段：按钮占满条带的高，好点；看得见的条画在 ::before 里，左右各缩 1px，相邻两段之间留 2px 缝；条最短 4px */
.pm-tl-seg {
  position: absolute; top: 0; height: 100%; min-width: 6px; margin: 0; padding: 0; border: 0; border-radius: 3px;
  background: transparent; cursor: pointer;
}
.pm-tl-seg::before { content: ''; position: absolute; left: 1px; right: 1px; top: 50%; transform: translateY(-50%); box-sizing: border-box; border-radius: 3px; }
@media (hover: hover) { .pm-tl-seg:hover::before { outline: 1px solid var(--pm-text-2); outline-offset: 1px; } }
`
