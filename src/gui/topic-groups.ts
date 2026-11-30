import { isPendingDelegated, type MemoryRecord } from '../record-schema.ts'
import type { Scope } from '../scope.ts'
import { maskSecrets, maskSecretSurface } from '../secrets.ts'
import { isIncompleteNote, outgoingLinks, resolveLiveFirst, type LocatedRecord } from '../storage/table.ts'
import type { MemoryStore } from '../store.ts'
import { readIndex, type IndexFiles } from '../topic-index.ts'
import { groupTopics } from '../topic-members.ts'
import type { DetailTopic, TopicGraph, TopicGroup } from './contract.ts'

/**
 * 记忆查看「按主题」的读取（topic-groups、topic-graph，以及记忆详情里的所在主题）：按精确作用域读当下的主题索引和记忆，打开时现取。
 * 只读：不进写入段、不写视图和派生数据。主题名、说明、曾用名按遮盖过密钥的索引读（同写入路径的遮盖规则）；
 * 主题页没有标题时主题名取自文件名，文件名不在那道遮盖里，给界面前另外遮盖一次。读不到的行露出的 id 来自手改的行，同样遮盖。
 */

type TopicStore = Pick<MemoryStore, 'readIndex' | 'readRaw'>

/** 主题名：索引里的文字已遮盖过，取自文件名的没有；遮盖过的文字再遮盖一次不变。 */
const topicName = (name: string) => maskSecrets(name)

/** 一个作用域的主题分组，连同分组用到的在用记录（按 id）。 */
export interface ScopeTopics {
  groups: TopicGroup[]
  /** 作用域里没有读不出的文件、没有读不全的目录。 */
  isComplete: boolean
  records: ReadonlyMap<string, MemoryRecord>
  /** 同 records，连同读到它的那个目录（读它的历史版本用）。 */
  located: ReadonlyMap<string, LocatedRecord>
}

/**
 * 一个作用域的主题分组。主题索引读不出（读索引报错；或还没有索引文件、而项目目录读不出）回 unreadable。
 * 还没有索引文件时按空索引分组，在用记忆全在「未整理」。子 agent 的待确认记录不进索引，也不列。
 * 主题页里的行指向的记忆这次没读到：作用域读全了说明它已经不在，这一行不列；没读全时它可能就是读不出的那条，列成读不到。
 * 同一条读不到的记忆在几页里都有行时只在先列出的那一组列一次（同读到的记忆归先列出的那一页）。
 */
export async function readScopeTopics(store: TopicStore, layer: Scope): Promise<ScopeTopics | 'unreadable'> {
  let files: IndexFiles | undefined
  try {
    files = await store.readIndex(layer, true)
  } catch {
    return 'unreadable'
  }
  const read = await store.readRaw(layer)
  if (files === undefined && read.directoryNotes.some(n => n.code === 'dir-unreadable')) return 'unreadable'
  const isComplete = read.quarantined.length === 0 && !read.directoryNotes.some(isIncompleteNote)
  const workspacePath = layer.kind === 'workspace' ? layer.workspacePath : undefined
  const liveLocated = resolveLiveFirst(read.records, { workspacePath }).filter(l => l.record.status === 'active' && !isPendingDelegated(l.record))
  const live = liveLocated.map(l => l.record)
  const present = new Set(read.records.map(l => l.record.id))
  const indexFiles = files ?? { entry: '', pages: {} }
  const index = readIndex(indexFiles)
  const unreadablePlaced = new Set<string>()
  const groups = groupTopics(indexFiles, live).map((g): TopicGroup => {
    const rows = g.isUnsorted ? index.unsorted : index.topics.find(t => t.fileName === g.fileName)!.memberIds
    const listed = new Set(g.members.map(r => r.id))
    const members = [...new Set(rows)].flatMap((id) => {
      if (listed.has(id)) return [{ id }]
      if (isComplete || present.has(id) || unreadablePlaced.has(id)) return []
      unreadablePlaced.add(id)
      return [{ id, isUnreadable: true as const, label: maskSecrets(id) }]
    })
    // 「未整理」末尾补进来的（索引里还没有行的）接在最后
    const extra = g.members.filter(r => !rows.includes(r.id)).map(r => ({ id: r.id }))
    return { fileName: g.fileName, name: topicName(g.name), about: g.about, aliases: [...g.aliases], isUnsorted: g.isUnsorted, members: [...members, ...extra] }
  })
  return { groups, isComplete, records: new Map(live.map(r => [r.id, r])), located: new Map(liveLocated.map(l => [l.record.id, l])) }
}

/** 一个主题里成员之间的链接；没有这个主题（「未整理」也不算）回 not-found，索引读不出回 unreadable。 */
export async function readTopicGraph(store: TopicStore, layer: Scope, fileName: string): Promise<TopicGraph | 'not-found' | 'unreadable'> {
  const topics = await readScopeTopics(store, layer)
  if (topics === 'unreadable') return 'unreadable'
  const group = topics.groups.find(g => g.fileName === fileName && !g.isUnsorted)
  if (group === undefined) return 'not-found'
  const members = group.members.flatMap(m => (m.isUnreadable === true ? [] : [topics.records.get(m.id)!]))
  const ids = new Set(members.map(r => r.id))
  const edges = members.flatMap(r => outgoingLinks(r).filter(l => ids.has(l.targetId) && l.targetId !== r.id).map(l => ({ from: r.id, to: l.targetId, kind: l.kind })))
  return {
    name: group.name, about: group.about,
    members: members.map(r => ({ id: r.id, name: maskSecretSurface(r).name })),
    edges,
    isComplete: !group.members.some(m => m.isUnreadable === true),
  }
}

/**
 * 记忆详情里这一条所在的主题：只读主题索引，不扫作用域里的记忆文件（详情每次打开、每次换中心都要取）。
 * 在用、不是待确认的记录才算在主题里；还没有索引文件、在「未整理」里、哪页都没有它的行时为 undefined。
 * 同一条在几页里都有行时归先列出的那一页（同 groupTopics）。count 是那一页里不同 id 的行数：
 * 行指向的记忆已经不在时也算进去，主题内的关系图以实际读到的成员为准。
 */
export async function readDetailTopic(store: Pick<MemoryStore, 'readIndex'>, layer: Scope, record: MemoryRecord): Promise<DetailTopic | undefined> {
  if (record.status !== 'active' || isPendingDelegated(record)) return undefined
  let files: IndexFiles | undefined
  try {
    files = await store.readIndex(layer, true)
  } catch {
    return { status: 'unreadable' }
  }
  if (files === undefined) return undefined
  const topic = readIndex(files).topics.find(t => t.memberIds.includes(record.id))
  return topic === undefined ? undefined : { status: 'member', fileName: topic.fileName, name: topicName(topic.name), count: new Set(topic.memberIds).size }
}
