/**
 * 主题内的关系图：从记忆详情的主题节点进来，列表原位换成它，顶上「返回列表」。
 * 数据打开时经 topic-graph 现取，不缓存。上面是主题名和说明；中间是成员之间记下的依据、相关、取代：连上的成员按主题页里的先后竖排，
 * 关系画成左侧的弧线，箭头指向被指的那条；下面「还没连上的 N 条」列出其余成员，超过 5 条只露 5 条，其余收在「展开其余」里。
 * 有成员读不出时（isComplete 为假）图上面写一句关系可能不全，「还没连上的」也标「可能不全」：读不出的那条可能连着别的；
 * 成员全都读不出时如实说，不说还没有记下关系。
 * 每个节点第二行写它和主题里其他记忆的关系（说法同关联图：依据、依据这条、相关……加对方的名称），读屏名称里也是这些。
 * 从哪一条进来的那个节点标出来。点图里或列表里的一条打开它的详情。名称是服务端遮盖过的，按纯文本显示。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { scopeKey, type Scope, type TopicGraph as TopicGraphData } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatNumber, useT } from '../i18n.tsx'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { BackBar } from './MemoryDetail.tsx'
import { activateKeys, fitText, useWidth } from './RelationGraph.tsx'

type Load = { kind: 'loading' } | { kind: 'ready'; data: TopicGraphData } | { kind: 'failed'; text: string }

/** 「还没连上的」先露几条。 */
export const UNLINKED_PREVIEW = 5

const NODE_H = 52
const ROW_GAP = 10
/** 指出去的弧从节点左缘中线偏上出发，指进来的落在偏下，箭头不叠在一起。 */
const PORT = 8
/** 弧线画在节点左边，留出最宽的弧所需的地方。 */
const ARC_STEP = 14
const ARC_MIN = 16
/** 弧线区最多占图宽的这一份：跨度再大，弧挤得紧一点，节点仍留在图里、至少占一半宽。 */
const ARC_MAX_SHARE = 0.3
const TEXT_X = 12

export function TopicGraph({ layer, fileName, fromId, session, onBack, onOpen }: {
  layer: Scope
  fileName: string
  /** 从哪一条的详情进来的：图里标出这一条。 */
  fromId: string
  session: BorrowedSession
  onBack: () => void
  /** 打开同一作用域里一条记忆的详情。 */
  onOpen: (id: string) => void
}) {
  const t = useT()
  const gateway = useGateway()
  const key = `${scopeKey(layer)}\u0000${fileName}`
  const [loaded, setLoaded] = useState<{ key: string; load: Load }>()
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  useEffect(() => {
    const id = sessionRef.current
    if (id === undefined) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'topic-graph', layer, topic: fileName }).then((r) => {
      if (!isCurrent) return
      const load: Load = r.ok
        ? (r.topicGraph !== undefined ? { kind: 'ready', data: r.topicGraph } : { kind: 'failed', text: t('detail.failed', { detail: r.cmd }) })
        : { kind: 'failed', text: r.notRun !== undefined ? t(NOT_RUN_KEYS[r.notRun]) : r.code === 'not-found' ? t('detail.topic.gone') : t('detail.failed', { detail: r.detail ?? r.code }) }
      setLoaded({ key, load })
    })
    return () => { isCurrent = false }
  }, [key, sessionId !== undefined])
  const load: Load = loaded?.key === key ? loaded.load : { kind: 'loading' }
  const back = <BackBar focusKey={key} onBack={onBack} />
  if (load.kind !== 'ready') {
    return (
      <div className="pm-detail">
        {back}
        <p className="pm-detail-message" role="status">{load.kind === 'loading' ? t('detail.loading') : load.text}</p>
      </div>
    )
  }
  const { name, about, members, edges, isComplete } = load.data
  const linked = new Set(edges.flatMap(e => [e.from, e.to]))
  const drawn = members.filter(m => linked.has(m.id))
  const unlinked = members.filter(m => !linked.has(m.id))
  return (
    <div className="pm-detail pm-topic-graph">
      {back}
      <div className="pm-detail-head"><h3 className="pm-detail-name">{name}</h3></div>
      {about !== '' ? <p className="pm-topic-about">{about}</p> : null}
      <section className="pm-detail-section" aria-label={t('detail.topic.title')}>
        <h4 className="pm-detail-title">{t('detail.topic.title')}</h4>
        {isComplete ? null : <p className="pm-detail-note">{t(members.length === 0 ? 'detail.topic.allUnreadable' : 'detail.topic.partial')}</p>}
        {edges.length > 0
          ? <ArcGraph members={drawn} edges={edges} fromId={fromId} onOpen={onOpen} />
          : members.length > 0 ? <p className="pm-detail-note">{t('detail.topic.noEdges')}</p> : null}
      </section>
      {unlinked.length > 0 ? <Unlinked members={unlinked} isComplete={isComplete} onOpen={onOpen} /> : null}
    </div>
  )
}

/** 竖排的成员，关系画成左侧的弧：相隔越远弧越宽。 */
function ArcGraph({ members, edges, fromId, onOpen }: {
  members: ReadonlyArray<{ id: string; name: string }>
  edges: TopicGraphData['edges']
  fromId: string
  onOpen: (id: string) => void
}) {
  const t = useT()
  const { ref, width } = useWidth()
  const arrowId = `pm-topic-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const rowOf = new Map(members.map((m, i) => [m.id, i]))
  const span = Math.max(1, ...edges.map(e => Math.abs(rowOf.get(e.from)! - rowOf.get(e.to)!)))
  const step = Math.min(ARC_STEP, Math.max(0, width * ARC_MAX_SHARE - ARC_MIN) / span)
  const left = ARC_MIN + span * step
  const nodeW = width - left - 8
  const yOf = (i: number) => 8 + i * (NODE_H + ROW_GAP)
  const height = yOf(members.length) - ROW_GAP + 8
  const sep = t('detail.graph.sep')
  const nameOf = new Map(members.map(m => [m.id, m.name]))
  /** 一个节点和其他成员的关系：先是它指出去的，再是指向它的，各按记下的先后。 */
  const relationsOf = (id: string) => [
    ...edges.filter(e => e.from === id).map(e => t('detail.topic.edge', { role: t(`detail.graph.role.${e.kind}-out`), name: nameOf.get(e.to)! })),
    ...edges.filter(e => e.to === id).map(e => t('detail.topic.edge', { role: t(`detail.graph.role.${e.kind}-in`), name: nameOf.get(e.from)! })),
  ]
  return (
    <div className="pm-graph" ref={ref}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={t('detail.topic.label')}>
        <defs>
          <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path d="M 0 0 L 8 4 L 0 8 z" className="pm-graph-arrow" />
          </marker>
        </defs>
        {edges.map((e) => {
          const a = rowOf.get(e.from)!
          const b = rowOf.get(e.to)!
          const ya = yOf(a) + NODE_H / 2 - PORT
          const yb = yOf(b) + NODE_H / 2 + PORT
          const bend = left - ARC_MIN - Math.abs(a - b) * step
          return (
            <path
              key={`${e.from}\u0000${e.to}\u0000${e.kind}`}
              d={`M ${left} ${ya} C ${bend} ${ya}, ${bend} ${yb}, ${left} ${yb}`}
              className="pm-graph-edge"
              markerEnd={`url(#${arrowId})`}
            />
          )
        })}
        {members.map((m, i) => {
          const isFrom = m.id === fromId
          const meta = [...(isFrom ? [t('detail.topic.from')] : []), ...relationsOf(m.id)]
          const label = [m.name, ...meta].join(sep)
          const open = () => { onOpen(m.id) }
          return (
            <g
              key={m.id}
              className={`pm-graph-node pm-graph-node--pickable${isFrom ? ' pm-graph-node--center' : ''}`}
              transform={`translate(${left} ${yOf(i)})`}
              role="button"
              aria-label={label}
              tabIndex={0}
              onClick={open}
              onKeyDown={activateKeys(open)}
            >
              <title>{label}</title>
              <rect width={nodeW} height={NODE_H} rx={10} />
              <text className="pm-graph-name" x={TEXT_X} y={22}>{fitText(m.name, nodeW - TEXT_X * 2, 13)}</text>
              <text className="pm-graph-meta" x={TEXT_X} y={40}>{fitText(meta.join(' · '), nodeW - TEXT_X * 2, 12)}</text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}

/** 还没连上的成员：先露 5 条，其余收在「展开其余 N 条」里。 */
function Unlinked({ members, isComplete, onOpen }: {
  members: ReadonlyArray<{ id: string; name: string }>
  isComplete: boolean
  onOpen: (id: string) => void
}) {
  const t = useT()
  const titleId = useId()
  const [isFull, setIsFull] = useState(false)
  const shown = isFull ? members : members.slice(0, UNLINKED_PREVIEW)
  const hidden = members.length - shown.length
  const list = useRef<HTMLUListElement>(null)
  /** 展开后「展开其余」按钮没了，焦点落到新露出的第一条（同记忆查看的组）。 */
  const expand = () => {
    flushSync(() => { setIsFull(true) })
    list.current?.querySelectorAll<HTMLButtonElement>('button')[UNLINKED_PREVIEW]?.focus()
  }
  return (
    <section className="pm-detail-section" aria-labelledby={titleId}>
      <h4 id={titleId} className="pm-detail-title pm-topic-unlinked-title">
        {t('detail.topic.unlinked', { n: formatNumber(members.length) })}
        {isComplete ? null : <Chip variant="neutral">{t('detail.topic.maybePartial')}</Chip>}
      </h4>
      <p className="pm-detail-note">{t('detail.topic.unlinkedAbout')}</p>
      <ul className="pm-topic-unlinked" ref={list}>
        {shown.map(m => (
          <li key={m.id}><button type="button" className="pm-topic-unlinked-item" onClick={() => { onOpen(m.id) }}>{m.name}</button></li>
        ))}
      </ul>
      {hidden > 0
        ? <div><Button variant="ghost" size="sm" onClick={expand}>{t('library.group.more', { n: formatNumber(hidden) })}</Button></div>
        : null}
    </section>
  )
}

export const topicGraphCss = `
.pm-topic-about { margin: -8px 0 0; padding: 0 16px; font-size: 13px; line-height: 1.55; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-topic-unlinked-title { display: flex; align-items: center; gap: 8px; }
.pm-topic-unlinked { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.pm-topic-unlinked-item {
  display: block; width: 100%; padding: 8px; margin: 0 -8px; box-sizing: content-box; border: 0; border-radius: 10px;
  background: transparent; font: inherit; font-size: 13px; line-height: 1.5; text-align: left; color: var(--pm-text); cursor: pointer; overflow-wrap: anywhere;
}
@media (hover: hover) { .pm-topic-unlinked-item:hover { background: var(--pm-hover); } }
`
