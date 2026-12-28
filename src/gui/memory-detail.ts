import { locateLinkTarget, reachableScopes } from '../links.ts'
import { historyWithMerged, readHistoryVersion } from '../merged-history.ts'
import { DREAMS_INITIATOR } from '../governance/write-gate.ts'
import { anchorHostKey, anchorHostOf, anchorsOf, hostNameOf, isDshAnchor, isPendingDelegated, isQuoteAnchor, type MemoryRecord } from '../record-schema.ts'
import { sameScope, scopeAt, scopeOfMemory, type Scope } from '../scope.ts'
import { maskSecrets, maskSecretSurface } from '../secrets.ts'
import { byVersionEnd, RECOVERED_VERSION, versionReason, type HistoryVersion, type VersionListing } from '../storage/history.ts'
import { byPosition, isIncompleteNote, outgoingLinks, type LinkRef, type LocatedFile } from '../storage/table.ts'
import type { MemoryStore } from '../store.ts'
import type { DetailTopic, HistoryEntry, LinkEdge, LinkNode, MemoryDetail, RecentAction, VersionAnchor, VersionDetail } from './contract.ts'
import { readRecentActions, type RecentActionsDeps } from './detail-undo.ts'
import { readDetailTopic } from './topic-groups.ts'
import { versionEntryKind, versionSpans } from './version-spans.ts'
import { toMemoryCard } from './views.ts'

/**
 * 记忆详情（memory-detail、read-version）：按精确作用域读一条记忆的历史版本、一层链接、所在的主题和最近的处理，打开时现取。
 * 只读：不进写入段、不清扫、不写视图和派生数据（存储层的两处例外见 detail-undo.ts 开头）。展示给界面的文字（变化原因、版本内容、邻居名称）都先遮盖密钥。
 */

type DetailStore = Pick<MemoryStore, 'locate' | 'history' | 'readRaw' | 'get' | 'hasPendingStep' | 'linksTo' | 'listWorkspaceDirs' | 'readIndex'>

/** 找不到这一条时：这个作用域读全了是 missing（确实不在），没读全是 unreadable（可能就是读不出的那个文件）。 */
export type CenterMiss = 'missing' | 'unreadable'

const centerMiss = async (store: DetailStore, layer: Scope): Promise<CenterMiss> => ((await isFullyRead(store, [layer])) ? 'missing' : 'unreadable')

/** 出处会话的标题：宿主给不出时 undefined（界面只写日期）。 */
export type SessionTitleOf = (sessionId: string) => Promise<string | undefined>

/**
 * 这一条的详情；在这个作用域里找不到时说是确实不在还是没读全。undo 是读「最近的处理」要的账本、快照和此刻；
 * sessionTitleOf 不给时出处会话都不带标题。
 */
export async function readMemoryDetail(
  store: DetailStore, layer: Scope, memoryId: string, undo: Omit<RecentActionsDeps, 'store'>, sessionTitleOf?: SessionTitleOf,
): Promise<MemoryDetail | CenterMiss> {
  const found = await store.locate(memoryId, layer)
  if (found === undefined) return centerMiss(store, layer)
  const record = byPosition(found)
  const listing = await historyWithMerged(store, found)
  return {
    memory: toMemoryCard(record, found.filePath),
    status: record.status,
    history: await historyOf(record, listing, sessionTitleOf),
    links: await linksOf(store, record, layer),
    ...await topicField(store, layer, record),
    ...await recentField({ ...undo, store }, layer, memoryId),
  }
}

/** 详情里的「最近的处理」：一条都没有时不带这个字段。 */
async function recentField(deps: RecentActionsDeps, layer: Scope, memoryId: string): Promise<{ recentActions?: RecentAction[] }> {
  const rows = await readRecentActions(deps, layer, memoryId)
  return rows.length === 0 ? {} : { recentActions: rows }
}

/** 详情里所在的主题：在「未整理」里时不带这个字段。 */
async function topicField(store: DetailStore, layer: Scope, record: MemoryRecord): Promise<{ topic?: DetailTopic }> {
  const topic = await readDetailTopic(store, layer, record)
  return topic === undefined ? {} : { topic }
}

/** 读这一条的一版历史；这一条在这个作用域里找不到时同 readMemoryDetail。versionId 由调用方先校验过写法。 */
export async function readVersionDetail(store: DetailStore, layer: Scope, memoryId: string, versionId: string): Promise<VersionDetail | CenterMiss> {
  const found = await store.locate(memoryId, layer)
  if (found === undefined) return centerMiss(store, layer)
  const read = await readHistoryVersion(store, found, versionId)
  if (read.kind !== 'found') return read.kind === 'unreadable' ? { status: 'unreadable' } : { status: 'missing', isComplete: read.isComplete }
  const masked = maskSecretSurface(read.version.record)
  return { status: 'found', versionId: read.version.versionId, name: masked.name, summary: masked.summary, content: masked.content, tags: masked.tags }
}

/** 文件里可手改的文字（原因、出处会话、找不到的链接 id）先遮盖再折行（跨行的密钥也认得出），每项一行。 */
export const maskedLine = (text: string) => maskSecrets(text).replace(/\s*[\r\n]+\s*/g, ' ').trim()

/** 详情的历史区：各版新的在前，空档和当前版的开始时刻同时间线（versionSpans），再带出处锚（并进来的版本不列）和它们会话的标题。 */
async function historyOf(record: MemoryRecord, listing: VersionListing, sessionTitleOf: SessionTitleOf | undefined): Promise<MemoryDetail['history']> {
  const { currentStartedAt, gaps } = versionSpans(record, listing)
  const newestFirst = [...listing.versions].sort((a, b) => byVersionEnd(b, a))
  const anchors = versionAnchors(record, newestFirst.filter(v => v.mergedFrom === undefined))
  const sessionTitles: Record<string, string> = {}
  if (sessionTitleOf !== undefined) {
    for (const session of new Set(anchors.filter(a => a.fromHost === undefined).map(a => a.rawSession))) {
      const title = await sessionTitleOf(session)
      if (title !== undefined) sessionTitles[maskedLine(session)] = maskedLine(title)
    }
  }
  return {
    versions: newestFirst.map(entryOf),
    isComplete: listing.isComplete,
    gaps,
    currentStartedAt,
    anchors: anchors.map(({ rawSession: _raw, ...anchor }) => anchor),
    sessionTitles,
  }
}

/**
 * 出处锚：当前版的、各版（调用方按新的在前给）的；原话出处锚不列，补回的版本除外（它就是从原话补回来的，那是它唯一的出处）。
 * 按会话 + 事件范围去重（别的宿主写下的再加宿主和原文摘要；留先看到的那份，也就是新的那一版的），再按时间先后排。
 * rawSession 是遮盖前的会话 id，只用来向宿主取标题。
 */
function versionAnchors(record: MemoryRecord, versions: readonly HistoryVersion[]): Array<VersionAnchor & { rawSession: string }> {
  const seen = new Set<string>()
  const out: Array<VersionAnchor & { rawSession: string }> = []
  const sources: Array<{ record: MemoryRecord; versionId?: string; isRecovered?: boolean }> = [
    { record },
    ...versions.map(v => ({ record: v.record, versionId: v.versionId, isRecovered: v.kind === RECOVERED_VERSION })),
  ]
  for (const source of sources) {
    for (const a of anchorsOf(source.record)) {
      if (isQuoteAnchor(a) && source.isRecovered !== true) continue
      const key = JSON.stringify([a.sessionId, a.eventRange, ...anchorHostKey(a)])
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        at: a.at, session: maskedLine(a.sessionId), rawSession: a.sessionId, ...(a.change !== undefined ? { change: a.change } : {}), isDreams: a.by === DREAMS_INITIATOR,
        ...(isDshAnchor(a) ? {} : { fromHost: maskedLine(hostNameOf(anchorHostOf(a))) }),
        ...(source.versionId !== undefined ? { versionId: source.versionId } : {}),
      })
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

function entryOf(version: HistoryVersion): HistoryEntry {
  const { record } = version
  const kind = versionEntryKind(version)
  return {
    versionId: version.versionId, startedAt: version.startedAt, endedAt: version.endedAt,
    reason: maskedLine(versionReason(version)),
    ...(record.factTime !== undefined ? { factTime: record.factTime } : {}),
    ...(record.source !== undefined ? { sourceSessionId: maskedLine(record.source.sessionId) } : {}),
    ...(version.mergedFrom !== undefined ? { mergedFrom: { id: version.mergedFrom, name: maskSecretSurface(record).name } } : {}),
    ...(kind !== undefined ? { kind } : {}),
  }
}

function nodeOf(found: LocatedFile): LinkNode {
  const record = byPosition(found)
  return { id: record.id, ...withScope(scopeOfMemory(record)), state: record.status, name: maskSecretSurface(record).name }
}

const withScope = (scope: Scope | undefined) => (scope === undefined ? {} : { scope })

/**
 * 一层链接：先是中心指出去的（按前提、相关、取代的顺序），再是指向中心的（按反向查询的顺序）。
 * 子 agent 的待确认记录被接受之前，它挂的链接不列：中心是待确认的就不列出去的，来源是待确认的那条不列。
 * 指出去的按 locateLinkTarget 认是哪一份；找不到时，够得着的作用域都读全了才算 missing，否则算 unreadable。
 * 读不到、已不在的节点只是显示用，id 给遮盖后的写法（文件里可手改）。
 * 指向中心的按来源目录认作用域，并且只列从来源的视角实际指向这一份的（pointsHere）。
 */
async function linksOf(store: DetailStore, center: MemoryRecord, layer: Scope): Promise<MemoryDetail['links']> {
  const edges: LinkEdge[] = []
  const seen = new Set<string>()
  const add = (edge: LinkEdge) => {
    const key = `${edge.direction}\u0000${edge.kind}\u0000${edge.node.scope === undefined ? '' : JSON.stringify(edge.node.scope)}\u0000${edge.node.id}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push(edge)
  }
  let reachableRead: Promise<boolean> | undefined
  if (!isPendingDelegated(center)) {
    for (const link of outgoingLinks(center)) {
      const target = await locateLinkTarget(store, layer, link.targetId)
      if (target !== undefined) { add({ kind: link.kind, direction: 'out', node: nodeOf(target) }); continue }
      reachableRead ??= isFullyRead(store, reachableScopes(layer))
      add({ kind: link.kind, direction: 'out', node: { id: maskedLine(link.targetId), state: (await reachableRead) ? 'missing' : 'unreadable' } })
    }
  }
  const incoming = await store.linksTo(center.id, layer)
  const scopeOfDir = await sourceScopes(store, layer)
  for (const ref of incoming.refs) {
    const source = await store.locate(ref.sourceId, scopeOfDir(ref))
    if (source !== undefined && isPendingDelegated(source.record)) continue
    if (source !== undefined && !(await pointsHere(store, source.record, center.id, layer))) continue
    add({ kind: ref.kind, direction: 'in', node: source === undefined ? { id: maskedLine(ref.sourceId), state: 'unreadable' } : nodeOf(source) })
  }
  return { edges, isComplete: incoming.isComplete }
}

/** 来源的链接从它的视角（locateLinkTarget）实际指向的是不是这一份：同 id 在全局和项目各有一份时，指向另一份的不算。 */
async function pointsHere(store: DetailStore, source: MemoryRecord, id: string, layer: Scope): Promise<boolean> {
  const from = scopeOfMemory(source)
  const target = from === undefined ? undefined : await locateLinkTarget(store, from, id)
  const at = target === undefined ? undefined : scopeOfMemory(target.record)
  return at !== undefined && sameScope(at, layer)
}

/**
 * 指向中心的来源在哪个作用域：反向查询看的目录（见 MemoryStore.linksTo）里，项目记忆只看本项目的；全局记忆看全局和各项目的，
 * 来源目录是哪个项目的目录就是哪个项目，其余是全局。
 */
async function sourceScopes(store: DetailStore, layer: Scope): Promise<(ref: LinkRef) => Scope> {
  if (layer.kind === 'workspace') return () => layer
  const projects = new Map((await store.listWorkspaceDirs()).entries.map(e => [e.dir, e.workspacePath]))
  return (ref) => {
    const workspacePath = ref.sourceDir === undefined ? undefined : projects.get(ref.sourceDir)
    return workspacePath === undefined ? layer : scopeAt(workspacePath)
  }
}

/** 这几个作用域（含归档）都读全了：没有读不出的文件、没有读不全的目录（读不了、缺标记）。项目作用域连带读全局目录，全局读不全也算没读全。 */
async function isFullyRead(store: DetailStore, scopes: readonly Scope[]): Promise<boolean> {
  for (const scope of scopes) {
    const read = await store.readRaw(scope, { includeArchive: true })
    if (read.quarantined.length > 0 || read.directoryNotes.some(isIncompleteNote)) return false
  }
  return true
}
