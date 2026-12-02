/**
 * 记忆查看「按主题」：主题组的数据（topic-groups 打开时现取，不缓存、不进视图文件）、组里的行、搜索的口径，
 * 以及列表上方的概况行和「整理一次索引」。
 * 组和组里的先后都按主题索引；一行是视图里的那张记忆卡，作用域读不全时指向读不出的记忆的那一行画成「读不到」。
 * 视图里有、主题分组里没有的卡（取主题之后才写下的、待确认的）接在「未整理」末尾，不会因为按主题看就不见了；
 * 主题里有、视图还没更新到的成员，组里写一行还有几条没列出。条数和「刚升级」按主题接口的成员算，列不准时不写数字。
 * 「整理一次索引」发 organize-index（认领范围、逐个操作落盘由服务端做），做完重取主题；体检视图说这个范围正在体检或整理时置灰。
 * 做成了操作的一次整理（中途停下的也算）结果旁边给「撤销」，发 undo 整批撤回，撤完同样重取主题。
 */
import { useEffect, useRef, useState } from 'react'
import { sameScope, scopeKey, type MemoryCard, type Scope, type TopicGroup, type TopicGroups } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession, type ExecutionResult } from '../gateway.ts'
import { formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import type { Failure } from '../command/protocol.ts'
import { useCommandRunner } from '../command/useCommandRunner.ts'
import { Button } from '../ui/Button.tsx'
import { matchesQuery } from './shared.tsx'

export type ReadyTopics = Extract<TopicGroups, { status: 'ready' }>

/** 主题组读到哪一步：读不出索引（unreadable）和命令没做成（failed）时，列表临时改按类型列出。 */
export type TopicLoad = { kind: 'loading' } | { kind: 'ready'; data: ReadyTopics } | { kind: 'unreadable' } | { kind: 'failed'; text: string }

function loadOf(r: ExecutionResult, t: Translate): TopicLoad {
  if (!r.ok) return { kind: 'failed', text: r.notRun !== undefined ? t(NOT_RUN_KEYS[r.notRun]) : r.detail ?? r.code }
  if (r.topics === undefined) return { kind: 'failed', text: r.cmd }
  return r.topics.status === 'ready' ? { kind: 'ready', data: r.topics } : { kind: 'unreadable' }
}

/**
 * hook：layer 给出时取这个作用域的主题组（换了 layer、调 reload 重取）；layer 为 undefined 时不取。
 * 重取期间仍给上一次读到的，不闪回「正在读取」。借来的会话在两个就绪的会话之间换了不重取：读的是磁盘上的索引。
 */
export function useTopicGroups(session: BorrowedSession, layer: Scope | undefined): { load: TopicLoad; reload: () => void } {
  const gateway = useGateway()
  const t = useT()
  const [loaded, setLoaded] = useState<{ key: string; load: TopicLoad }>()
  const [round, setRound] = useState(0)
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const layerKey = layer === undefined ? undefined : scopeKey(layer)
  useEffect(() => {
    const id = sessionRef.current
    if (layer === undefined || layerKey === undefined || id === undefined) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'topic-groups', layer }).then((r) => { if (isCurrent) setLoaded({ key: layerKey, load: loadOf(r, t) }) })
    return () => { isCurrent = false }
  }, [layerKey, round, sessionId !== undefined])
  return { load: loaded !== undefined && loaded.key === layerKey ? loaded.load : { kind: 'loading' }, reload: () => { setRound(n => n + 1) } }
}

/** 组里指向读不出的记忆的一行：id 用来和视图里的卡对应，不显示；label 是显示用的（密钥遮盖过）。 */
export interface UnreadableRow { id: string; isUnreadable: true; label: string }
export type TopicRow = MemoryCard | UnreadableRow
export const isUnreadableRow = (row: TopicRow): row is UnreadableRow => 'isUnreadable' in row

/** 一组：要画的行，和主题里有、视图里还没有卡片的成员数（视图稍后更新）。 */
export interface TopicRows { group: TopicGroup; rows: TopicRow[]; notListed: number }

/**
 * 主题组配上视图里的卡：成员按组里的先后，读不出的成员是一行「读不到」（视图里它的旧卡片不再另外列），
 * 视图里（还）没有卡片的成员记进 notListed，本页知道刚删掉的（isGone）不算；视图里有、哪个组都没列的卡按视图里的顺序接在「未整理」末尾。
 */
export function topicRows(groups: readonly TopicGroup[], cards: readonly MemoryCard[], isGone: (id: string) => boolean = () => false): TopicRows[] {
  const byId = new Map(cards.map(c => [c.id, c]))
  const placed = new Set<string>()
  const out = groups.map((group): TopicRows => {
    let notListed = 0
    const rows = group.members.flatMap((m): TopicRow[] => {
      if (placed.has(m.id)) return []
      placed.add(m.id)
      if (m.isUnreadable === true) return [{ id: m.id, isUnreadable: true, label: m.label ?? m.id }]
      const card = byId.get(m.id)
      if (card === undefined) {
        if (!isGone(m.id)) notListed += 1
        return []
      }
      return [card]
    })
    return { group, rows, notListed }
  })
  const rest = cards.filter(c => !placed.has(c.id))
  return out.map(g => (g.group.isUnsorted ? { ...g, rows: [...g.rows, ...rest] } : g))
}

/** 搜索命中主题名、说明或曾用名（同 matchesQuery 的口径：去首尾空白、不分大小写的子串）。「未整理」不按名字命中。 */
export function matchesTopic(group: TopicGroup, query: string): boolean {
  const q = query.trim().toLowerCase()
  return q !== '' && !group.isUnsorted && [group.name, group.about, ...group.aliases].some(text => text.toLowerCase().includes(q))
}

/** 搜索时每组列哪些行：命中主题的整组列出；其余按条过滤（keepId 是展开着修改面板的那一条，不被滤掉），读不到的行不列。 */
export function searchTopicRows(groups: readonly TopicRows[], query: string, keepId: string | undefined): TopicRows[] {
  if (query.trim() === '') return [...groups]
  return groups.map(g => (matchesTopic(g.group, query)
    ? g
    : { ...g, notListed: 0, rows: g.rows.filter(r => !isUnreadableRow(r) && (matchesQuery(r, query) || r.id === keepId)) }))
}

/**
 * 概况：主题数（「未整理」不算）、条数、「未整理」的条数，都算上视图还没更新到的成员；isListed 是没有这样的成员（条数列得准）。
 * isFresh 是刚升级的样子，只按主题接口的成员判断（视图里的旧卡片不算）：除「未整理」外的主题都没有成员，
 * 「未整理」里至少有一条读得到的记忆（有空主题也算；0 条记忆的新库不算）。
 */
export function topicSummary(groups: readonly TopicRows[]): { topics: number; rows: number; unsorted: number; isListed: boolean; isFresh: boolean } {
  const named = groups.filter(g => !g.group.isUnsorted)
  const rest = groups.find(g => g.group.isUnsorted)
  const sizeOf = (g: TopicRows) => g.rows.length + g.notListed
  return {
    topics: named.length,
    rows: groups.reduce((n, g) => n + sizeOf(g), 0),
    unsorted: rest === undefined ? 0 : sizeOf(rest),
    isListed: groups.every(g => g.notListed === 0),
    isFresh: named.every(g => g.group.members.length === 0) && rest !== undefined && rest.group.members.some(m => m.isUnreadable !== true),
  }
}

/** 「几个主题 · 几条 · 未整理几条」：英文按单复数取词。 */
function countsText(summary: ReturnType<typeof topicSummary>, t: Translate): string {
  return [
    t(summary.topics === 1 ? 'library.topics.countTopics.one' : 'library.topics.countTopics', { n: formatNumber(summary.topics) }),
    t(summary.rows === 1 ? 'library.topics.countMemories.one' : 'library.topics.countMemories', { n: formatNumber(summary.rows) }),
    t('library.topics.countUnsorted', { n: formatNumber(summary.unsorted) }),
  ].join(' · ')
}

const ORGANIZE = 'organize-index'
const UNDO_ORGANIZE = 'organize-index-undo'

/** 整理、撤销回 busy：范围正被体检或整理认领着，换成本地的说法（服务端原话只有中文）。 */
const BUSY: Failure = { kind: 'failed', code: 'busy', detail: 'library.topics.busy', isLocalized: true }

/**
 * 整理之后的结果行。organized：text 是结果那句话，decisionId 给了就能撤销；isStale 是撤销时动过的主题都又被改过、什么都没撤，
 * 结果留着、下面写明，不再给撤销。undone：撤销了，skipped 是之后又被改过、没撤的几处。
 */
type ResultRow = { kind: 'organized'; text: string; decisionId: string | undefined; isStale?: true } | { kind: 'undone'; skipped: number }

/**
 * 列表上方一行概况：几个主题、几条、未整理几条、上次整理的时间，右边「整理一次索引」。读不全时不写数字；刚升级时换成一句说明，按钮不变。
 * 体检视图说这个范围正在体检或整理时按钮置灰，旁边写明；视图不知道、点下去回 busy 时同一句话写在这一行下面。
 */
export function TopicOverview({ layer, data, groups, session, now, onChanged }: {
  layer: Scope
  data: ReadyTopics
  /** 没经搜索过滤的组。 */
  groups: readonly TopicRows[]
  session: BorrowedSession
  now: number
  /** 整理做完（含没有要调整的）、撤销之后：重取主题。 */
  onChanged: () => void
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const checkups = useGateway().useView(session, 'checkups')
  const isInProgress = checkups.status === 'ready' && checkups.data.scopes.some(s => sameScope(s.scope, layer) && s.isInProgress)
  const [done, setDone] = useState<ResultRow>()
  const summary = topicSummary(groups)
  const organized = data.organizedAt === null ? t('library.topics.neverOrganized') : t('library.topics.organizedAt', { date: formatDay(data.organizedAt, now, t) })
  const counts = !data.isComplete ? t('library.topics.countsPartial') : !summary.isListed ? t('library.topics.countsPending') : countsText(summary, t)
  // 读不全时先说读不全，不换成升级说明
  const line = data.isComplete && summary.isFresh ? t('library.topics.fresh') : `${counts} · ${organized}`
  const organize = () => {
    setDone(undefined)
    runner.run(ORGANIZE, { cmd: 'organize-index', scope: layer }, {
      onOk(result) {
        const applied = result.organized?.applied ?? 0
        const n = { n: formatNumber(applied) }
        const text = result.isPartial === true ? t(applied === 1 ? 'library.topics.organizedPartial.one' : 'library.topics.organizedPartial', n)
          : applied === 0 ? t('library.topics.organizedNone') : t(applied === 1 ? 'library.topics.organized.one' : 'library.topics.organized', n)
        setDone({ kind: 'organized', text, decisionId: applied > 0 ? result.decisionId : undefined })
        onChanged()
      },
      onFailed: failure => (failure.code === 'busy' ? BUSY : false),
    })
  }
  const undo = (decisionId: string) => {
    runner.run(UNDO_ORGANIZE, { cmd: 'undo', decisionId }, {
      onOk(result) {
        setDone({ kind: 'undone', skipped: result.undoSkipped ?? 0 })
        onChanged()
      },
      onFailed(failure) {
        if (failure.code === 'busy') return BUSY
        if (failure.code !== 'stale') return false
        setDone(prev => (prev?.kind === 'organized' ? { ...prev, decisionId: undefined, isStale: true } : prev))
        return true
      },
    })
  }
  const undoId = done?.kind === 'organized' ? done.decisionId : undefined
  const undoneText = (skipped: number) => (skipped === 0 ? t('library.topics.undone')
    : t(skipped === 1 ? 'library.topics.undoneSkipped.one' : 'library.topics.undoneSkipped', { n: formatNumber(skipped) }))
  return (
    <div className="pm-lib-topics">
      <div className="pm-lib-topics-row">
        <p className="pm-lib-topics-line" role="status">{line}</p>
        {isInProgress ? <span className="pm-lib-topics-busy">{t('library.topics.busy')}</span> : null}
        {/* 撤销在途时也不能整理：撤销回来会把结果行写成已撤销，盖掉新的那一次 */}
        <Button size="sm" unavailable={isInProgress ? t('library.topics.busy') : runner.unavailable(ORGANIZE) ?? runner.unavailable(UNDO_ORGANIZE)} onClick={organize}>
          {t('library.topics.organize')}
        </Button>
      </div>
      {done !== undefined
        ? (
          <div className="pm-lib-result">
            <div role="status">
              <p className="pm-lib-topics-done">{done.kind === 'organized' ? done.text : undoneText(done.skipped)}</p>
              {done.kind === 'organized' && done.isStale === true ? <p className="pm-lib-topics-done">{t('library.topics.undoStale')}</p> : null}
            </div>
            {undoId !== undefined
              ? <Button variant="ghost" size="sm" unavailable={runner.unavailable(UNDO_ORGANIZE)} onClick={() => { undo(undoId) }}>{t('library.undo')}</Button>
              : null}
          </div>
        )
        : null}
      <CommandFeedback runner={runner} id={ORGANIZE} />
      <CommandFeedback runner={runner} id={UNDO_ORGANIZE} />
    </div>
  )
}

export const topicsCss = `
.pm-lib-topics { display: flex; flex-direction: column; gap: 4px; padding: 0 0 0 16px; }
/* 窄的时候概况保底 240px，进行中的说明和按钮换到下一行 */
.pm-lib-topics-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; }
.pm-lib-topics-line { flex: 1 1 240px; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-lib-topics-busy { flex-shrink: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-lib-topics-done { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
