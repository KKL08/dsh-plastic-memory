import { createHash } from 'node:crypto'
import { anchorHostOf, anchorsOf } from '../record-schema.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { isInScope } from '../scope.ts'
import type { Scope } from '../scope.ts'
import { anchorTerms } from '../search/ranking.ts'
import { estimateTokens } from '../snapshot.ts'
import type { IndexFiles } from '../topic-index.ts'
import { memoryFingerprint } from '../vector/embedding.ts'
import type { VectorLayer } from '../vector/lifecycle.ts'
import { groupTopics } from '../topic-members.ts'
import { memberCopyKey } from './checkup-plan.ts'
import { semanticMemoryLine, SEMANTIC_BATCH_TOKEN_BUDGET } from './semantic-scan.ts'
import { meaningfulTerms } from './session-review.ts'

// 同一主体可能跨类型、跨时间反复出现，保留多条对照，同时限制常见词带出的组合。
const KEYWORD_LIMIT = 8
// 同主题、同会话只提供间接线索，合用关键词一半的名额。
const CONTEXT_LIMIT = 4
// 和主题、会话合计的名额相同，给没有共同词的组合单留一份名额。
const VECTOR_LIMIT = 4
// 仅在少数记录里出现的共同词才适合识别主体，避免大类通用词触发取值加权。
const RARE_TERM_LIMIT = 8
// 同一主体出现两种取值，按多命中一份相同线索计分，优先于只重复主体的记录。
const VALUE_BOOST = 2
// 一个类型不超过这么多条时整类互比，每条最多补 49 对：短小的偏好类记忆常常没有共同词，靠关键词找不到对手。
const SMALL_TYPE_LIMIT = 50

/**
 * 每轮每个副本「被别人选中」的普通组合最多留几个。自己选的（关键词 8、主题会话 4、向量 4）不占这个名额，
 * 两端都是自己选的组合一定留；所以一个副本牵涉的普通组合最多 28 个，必带和小类型另算。
 */
export const CHECKUP_CANDIDATE_LIMIT = 12

type Pair = readonly [left: string, right: string]
type PairPick = { left: boolean; right: boolean }

/** 一个组合可由多个来源共同选中。 */
export type Source = 'pending' | 'finding' | 'link' | 'small-type' | 'keyword' | 'topic' | 'session' | 'vector'

/** 一轮准入后的可见记忆，同一 id 只留本轮选中的副本。两类必带对都用 memberCopyKey，不带指纹。 */
export interface CandidateInput {
  records: readonly MemoryRecord[]
  scope: Scope
  pending: readonly Pair[]
  findings: readonly Pair[]
  /** 本轮作用域自己的主题索引。 */
  index: IndexFiles
  /** 按副本键给出本轮已过准入和自选名额限制的近邻。 */
  neighbors?: ReadonlyMap<string, readonly string[]>
  /** 同一次体检的各轮共用，按记录对象复用分词。记录须保持不变，体检结束即弃，不缓存轮内词频。 */
  termCache?: WeakMap<MemoryRecord, ReturnType<typeof termsOf>>
}

/** 无向组合按副本键升序排列两端。多路命中只返回一次，必带组合不受名额限制。 */
export interface CheckupCandidate {
  left: string
  right: string
  score: number
  sources: Source[]
  isRequired: boolean
}

/** 单条估算达到单批预算时单独检查，不参与配对。 */
export function isCheckupOversized(estimatedTokens: number): boolean {
  return estimatedTokens >= SEMANTIC_BATCH_TOKEN_BUDGET
}

function termsOf(record: MemoryRecord, parts: Map<string, string[]>) {
  const current = [record.name, record.summary, ...record.tags, record.content].join('\n')
  const text = [current, ...(record.changeTrail ?? []).map(change => change.previous)].join('\n')
  const terms = new Set<string>()
  // 两种取词都在空白处分开，重复的标题和段落只需分一次。
  for (const part of text.split(/\s+/)) {
    if (!parts.has(part)) parts.set(part, [...meaningfulTerms(part), ...anchorTerms(part)])
    for (const term of parts.get(part)!) terms.add(term)
  }
  // 旧原文只找共同词。年份要有日期上下文，避免误伤像素宽度。裸整数从三位起，排除步骤和短计数。
  const stripped = current.toLowerCase()
    .replace(/mem_[\w-]+|\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/(?<!\w)\d{4}(?:\s*年|(?:[-/.]\d{1,2}(?:[-/.]\d{1,2})?|[01]\d[0-3]\d)(?!\d))/g, ' ')
  const values = new Set(stripped.match(/(?<![a-z0-9])v\d+(?:\.\d+)*\b|(?<!\w)(?:\d{3,}|\d+(?:\.\d+)+)(?!\w)/g))
  const hash = createHash('sha1').update(text).digest().readUInt32LE()
  const idHash = createHash('sha1').update(record.id).digest().readUInt32LE()
  return { terms, values, hash, idHash }
}

function hasDistinctValues(a: Set<string>, b: Set<string>) {
  return [...a].some(value => !b.has(value)) && [...b].some(value => !a.has(value))
}

function keywordIndex(words: ReturnType<typeof termsOf>[]) {
  const postings = new Map<string, number[]>()
  words.forEach(({ terms }, i) => {
    for (const term of terms) {
      if (!postings.has(term)) postings.set(term, [])
      postings.get(term)!.push(i)
    }
  })
  // 成段重复的文字常产生上百份相同的倒排表。合并权重后，每条记忆对同一批成员只累加一次。
  const groups = new Map<string, { members: number[]; weight: number }>()
  for (const term of [...postings.keys()].sort()) {
    const members = postings.get(term)!
    if (members.length === 1) continue
    const key = members.join(',')
    // 取对数减轻稀有取值对排名的影响，避免汇总只靠复述一个值排到前面。加一让全轮共有词也能计分。
    const weight = Math.log1p(words.length / members.length)
    const group = groups.get(key)
    if (group) group.weight += weight
    else groups.set(key, { members, weight })
  }
  const lists = words.map((): { members: number[]; weight: number }[] => [])
  for (const group of groups.values()) {
    for (const i of group.members) lists[i].push(group)
  }
  return lists
}

// 只维护入选的几个名次，不给整行候选排序。
function offer(best: number[], j: number, limit: number, compare: (a: number, b: number) => number) {
  let pos = best.length
  while (pos > 0 && compare(j, best[pos - 1]) < 0) pos--
  if (pos < limit) {
    best.splice(pos, 0, j)
    if (best.length > limit) best.pop()
  }
}

// 一端没选它、而那一端被别人选中的名额已满，就不留：热门记忆的组合数有界，它自己选的不会被反向入选挤掉。
function limitCandidates(pairs: CheckupCandidate[], picks: ReadonlyMap<CheckupCandidate, PairPick>, tie: (pair: CheckupCandidate) => number) {
  const inbound = new Map<string, number>()
  const room = (copy: string, picked: boolean) => picked || (inbound.get(copy) ?? 0) < CHECKUP_CANDIDATE_LIMIT
  return pairs.sort((a, b) => b.score - a.score || tie(a) - tie(b)).filter(pair => {
    if (pair.isRequired || pair.sources.includes('small-type')) return true
    const pick = picks.get(pair)!
    if (!room(pair.left, pick.left) || !room(pair.right, pick.right)) return false
    if (!pick.left) inbound.set(pair.left, (inbound.get(pair.left) ?? 0) + 1)
    if (!pick.right) inbound.set(pair.right, (inbound.get(pair.right) ?? 0) + 1)
    return true
  })
}

/** 先选必带和小类型，供各路共用同一轮的准入和已选组合。每轮只用一次。 */
export function prepareCheckupPairs(input: CandidateInput) {
  const entries = input.records.map(record => ({ record, copy: memberCopyKey(record), cost: estimateTokens(semanticMemoryLine(record)) }))
    .filter(entry => !isCheckupOversized(entry.cost))
    .sort((a, b) => a.copy < b.copy ? -1 : a.copy > b.copy ? 1 : 0)
  const byCopy = new Map(entries.map(({ copy }, i) => [copy, i]))
  const byId = new Map(entries.map(({ record }, i) => [record.id, i]))
  const pairs = new Map<number, CheckupCandidate>()
  const picks = new Map<CheckupCandidate, PairPick>()

  function eligible(i: number, j: number) {
    const a = entries[i]
    const b = entries[j]
    return i !== j && a.cost + b.cost <= SEMANTIC_BATCH_TOKEN_BUDGET
      && (input.scope.kind === 'global' || a.record.scope === 'workspace' || b.record.scope === 'workspace')
  }

  function pairKey(i: number, j: number) {
    return Math.min(i, j) * entries.length + Math.max(i, j)
  }

  function add(i: number | undefined, j: number | undefined, source: Source, score = 0) {
    if (i === undefined || j === undefined || !eligible(i, j)) return
    const left = Math.min(i, j)
    const right = Math.max(i, j)
    const key = pairKey(i, j)
    let current = pairs.get(key)
    if (current === undefined) {
      const isRequired = source === 'pending' || source === 'finding' || source === 'link'
      current = { left: entries[left].copy, right: entries[right].copy, score, sources: [source], isRequired }
      pairs.set(key, current)
      picks.set(current, { left: false, right: false })
    } else if (!current.sources.includes(source)) current.sources.push(source)
    // 关键词、主题、会话、向量四路由 i 这一端选出。
    if (source === 'keyword' || source === 'topic' || source === 'session' || source === 'vector') {
      const pick = picks.get(current)!
      if (i === left) pick.left = true
      else pick.right = true
    }
  }

  for (const [a, b] of input.pending) add(byCopy.get(a), byCopy.get(b), 'pending')
  for (const [a, b] of input.findings) add(byCopy.get(a), byCopy.get(b), 'finding')
  entries.forEach(({ record }, i) => {
    for (const id of record.related ?? []) add(i, byId.get(id), 'link')
    for (const premise of record.premises ?? []) add(i, byId.get(premise.id), 'link')
    for (const id of record.supersedes ?? []) add(i, byId.get(id), 'link')
  })

  // 类型大小按准入集合算，超长记忆不参选，也不会把大类型变成小类型。
  const types = new Map<string, MemoryRecord[]>()
  for (const record of input.records) {
    if (!types.has(record.type)) types.set(record.type, [])
    types.get(record.type)!.push(record)
  }
  for (const members of types.values()) {
    if (members.length > SMALL_TYPE_LIMIT) continue
    members.forEach((r, i) => {
      for (let j = 0; j < i; j++) add(byId.get(r.id), byId.get(members[j].id), 'small-type')
    })
  }

  const isChosen = (pair: CheckupCandidate | undefined) => pair !== undefined && (pair.isRequired || pair.sources.includes('small-type'))
  async function neighbors(vectors: Pick<VectorLayer, 'neighbors'>, signal?: AbortSignal) {
    const copies = entries.map(({ copy, record }) => ({ copyKey: copy, fingerprint: memoryFingerprint(record) }))
    const result = await vectors.neighbors(copies, VECTOR_LIMIT, signal, (left, right) => {
      const i = byCopy.get(left)!
      const j = byCopy.get(right)!
      return eligible(i, j) && !isChosen(pairs.get(pairKey(i, j)))
    })
    return result?.neighbors
  }
  return { entries, byCopy, byId, pairs, picks, eligible, pairKey, add, isChosen, neighbors }
}

/**
 * 在内存中选出本轮要比较的副本对，按分数降序返回，必带与否看 isRequired。
 * 传入 prepared 时须与本轮输入对应，选对会更新其中的来源和名额记录，不能复用。
 */
export function checkupCandidates(input: CandidateInput, prepared = prepareCheckupPairs(input)): CheckupCandidate[] {
  const { entries, byCopy, byId, pairs, picks, eligible, pairKey, add, isChosen } = prepared
  const records = entries.map(entry => entry.record)
  const topics = new Map<number, number[]>()
  for (const group of groupTopics(input.index, records.filter(r => isInScope(r, input.scope)))) {
    if (group.isUnsorted) continue
    const members = group.members.map(r => byId.get(r.id)!)
    for (const i of members) topics.set(i, members)
  }
  const sessions = new Map<string, number[]>()
  // 不同宿主的会话可能同名，连宿主一起比
  const sessionIds = records.map((record, i) => {
    const ids = new Set(anchorsOf(record).map(anchor => JSON.stringify([anchorHostOf(anchor), anchor.sessionId])))
    for (const id of ids) {
      if (!sessions.has(id)) sessions.set(id, [])
      sessions.get(id)!.push(i)
    }
    return ids
  })

  const parts = new Map<string, string[]>()
  const words = records.map(record => {
    const cached = input.termCache?.get(record)
    if (cached) return cached
    const result = termsOf(record, parts)
    input.termCache?.set(record, result)
    return result
  })
  const lists = keywordIndex(words)
  // 用两端的文字哈希破平手，文字相同时再用 id 哈希，避免项目路径和编号顺序影响排名。
  const tie = (i: number, j: number) =>
    (words[i].hash ^ words[j].hash) + ((words[i].idHash ^ words[j].idHash) >>> 0) / 2 ** 32
  const scores = new Float64Array(records.length)
  const rare = new Uint8Array(records.length)
  records.forEach((record, i) => {
    const touched: number[] = []
    for (const { members, weight } of lists[i]) {
      for (const j of members) {
        if (!scores[j]) touched.push(j)
        scores[j] += weight
        if (members.length <= RARE_TERM_LIMIT) rare[j] = 1
      }
    }
    const keywords: number[] = []
    const context: number[] = []
    const distance = (j: number) => Math.abs(records[j].createdAt - record.createdAt)
    const compare = (a: number, b: number) => scores[b] - scores[a] || tie(i, a) - tie(i, b)
    const compareContext = (a: number, b: number) =>
      scores[b] - scores[a] || distance(a) - distance(b) || tie(i, a) - tie(i, b)
    for (const j of touched) {
      if (!eligible(i, j)) continue
      // 两边对称地压低长文分数。立方根比平方根更能保留一长一短的同主体配置。
      scores[j] /= Math.cbrt(words[i].terms.size * words[j].terms.size)
      if (rare[j] && hasDistinctValues(words[i].values, words[j].values)) scores[j] *= VALUE_BOOST
      const pair = pairs.get(pairKey(i, j))
      if (pair) pair.score = scores[j]
      // 必带和小类型已经选上的组合不占名额，只补上命中来源和分数
      if (isChosen(pair)) add(i, j, 'keyword', scores[j])
      else offer(keywords, j, KEYWORD_LIMIT, compare)
    }
    for (const j of keywords) add(i, j, 'keyword', scores[j])

    const session = new Set<number>()
    for (const id of sessionIds[i]) for (const j of sessions.get(id)!) session.add(j)
    const topic = topics.get(i)
    const neighbors = new Set(topic)
    for (const j of session) neighbors.add(j)
    function addContext(j: number) {
      if (topic && topic === topics.get(j)) add(i, j, 'topic', scores[j])
      if (session.has(j)) add(i, j, 'session', scores[j])
    }
    for (const j of neighbors) {
      if (!eligible(i, j)) continue
      if (isChosen(pairs.get(pairKey(i, j)))) addContext(j)
      else offer(context, j, CONTEXT_LIMIT, compareContext)
    }
    for (const j of context) addContext(j)
    for (const copy of input.neighbors?.get(entries[i].copy) ?? []) {
      const j = byCopy.get(copy)!
      add(i, j, 'vector', scores[j])
    }
    for (const j of touched) {
      scores[j] = 0
      rare[j] = 0
    }
  })
  return limitCandidates([...pairs.values()], picks, pair => tie(byCopy.get(pair.left)!, byCopy.get(pair.right)!))
}
