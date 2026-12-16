import type { MemoryRecord } from '../record-schema.ts'
import { estimateTokens } from '../snapshot.ts'
import { isCheckupOversized } from './checkup-candidates.ts'
import type { CheckupCandidate } from './checkup-candidates.ts'
import type { Evidence } from './checkup-evidence.ts'
import { compareRoundKeys, memberCopyKey, REFRESH_AFTER_MS, type PlanStep } from './checkup-plan.ts'
import { semanticMemoryLine, SEMANTIC_BATCH_TOKEN_BUDGET } from './semantic-scan.ts'

const costOf = (r: MemoryRecord) => estimateTokens(semanticMemoryLine(r))

/** 按一轮准入后的全部可见记忆判断。装得下时沿用整批命中和分批逻辑。 */
export function fitsCheckupBatch(records: readonly MemoryRecord[]): boolean {
  let total = 0
  for (const r of records) {
    total += costOf(r)
    if (total > SEMANTIC_BATCH_TOKEN_BUDGET) return false
  }
  return true
}

/**
 * 一轮待发的批，成员按装入顺序排列。调用方按成员配规则，再估算整批提示词。
 * 刷新批的 checkedAt 取批内待刷新项里最早的检查时刻，供各轮合排。
 */
export type CheckupBatch = { records: MemoryRecord[] } & BatchPriority

type BatchPriority = { kind: 'required' | 'pending' } | { kind: 'refresh'; checkedAt: number }
type Pair = Pick<CheckupCandidate, 'left' | 'right'>
type Refresh = Pair & { checkedAt: number }
type Neighbor = { copy: string; other: string; rank: number }

// 只看最新有效证据。没有候选的记忆把自身当作刷新对象，两端指向同一份副本。
function checksDue(copies: Iterable<string>, candidates: readonly CheckupCandidate[], evidence: Evidence, now: number) {
  const unchecked = new Set<string>()
  const required: CheckupCandidate[] = []
  const pending: CheckupCandidate[] = []
  const refresh: Refresh[] = []
  const hasCandidate = new Set<string>()
  const before = now - REFRESH_AFTER_MS
  for (const p of candidates) {
    hasCandidate.add(p.left)
    hasCandidate.add(p.right)
    const row = evidence.pairChecked(p.left, p.right)
    if (!row) (p.isRequired ? required : pending).push(p)
    else if (row.checkedAt < before) refresh.push({ left: p.left, right: p.right, checkedAt: row.checkedAt })
  }
  for (const copy of copies) {
    const row = evidence.selfChecked(copy)
    if (!row) unchecked.add(copy)
    else if (!hasCandidate.has(copy) && row.checkedAt < before) refresh.push({ left: copy, right: copy, checkedAt: row.checkedAt })
  }

  // 稳定排序保留召回时的分数顺序。必查牵涉的普通组合只提前，不升级成必带。
  const urgent = new Set(unchecked)
  for (const p of required) {
    urgent.add(p.left)
    urgent.add(p.right)
  }
  const priority = (p: Pair) => Number(urgent.has(p.left) || urgent.has(p.right))
  pending.sort((a, b) => priority(b) - priority(a))
  refresh.sort((a, b) => a.checkedAt - b.checkedAt)
  return { unchecked, required, pending, refresh }
}

/**
 * 只用于一批装不下的轮。候选按召回的分数降序传入，证据和记忆取自同一轮。
 * 返回整轮计划，依次为必查、待比、刷新。上限外的组合下次按成功发出的批重新判。
 */
export function packCheckupRound(input: {
  records: readonly MemoryRecord[]
  candidates: readonly CheckupCandidate[]
  evidence: Evidence
  now: number
  /** 项目轮交给全局轮的全局记忆副本：不排自身检查、不刷新自身，牵涉的候选组合照旧。 */
  delegated?: ReadonlySet<string>
}): CheckupBatch[] {
  const copies = new Map(input.records.map(r => [memberCopyKey(r), { record: r, cost: costOf(r) }]))
  const cost = (copy: string) => copies.get(copy)!.cost
  const { unchecked, required, pending, refresh } = checksDue([...copies.keys()].filter(copy => !input.delegated?.has(copy)), input.candidates, input.evidence, input.now)
  const neighbors = new Map<string, Neighbor[]>([...copies.keys()].map(copy => [copy, []]))
  for (const [rank, { left, right }] of [...required, ...pending].entries()) {
    neighbors.get(left)!.push({ copy: left, other: right, rank })
    neighbors.get(right)!.push({ copy: right, other: left, rank })
  }

  const batches: Array<BatchPriority & { members: Set<string> }> = []
  const covered = (a: string, b: string) => batches.some(batch => batch.members.has(a) && batch.members.has(b))
  let members = new Set<string>()
  let used = 0
  const extra = (copy: string) => members.has(copy) ? 0 : cost(copy)
  function add(copy: string) {
    used += extra(copy)
    members.add(copy)
  }
  function flush(priority: BatchPriority) {
    if (!members.size) return
    batches.push({ ...priority, members })
    members = new Set()
    used = 0
  }

  // 自身检查占多批时，每条先过一遍。只从还没装过的记忆里找同伴，跨批的组合随后另装。
  const needsSeveral = [...unchecked].reduce((n, copy) => n + cost(copy), 0) > SEMANTIC_BATCH_TOKEN_BUDGET
  const overlap = new Map<string, number>()
  function addSelf(copy: string) {
    if (members.has(copy)) return
    add(copy)
    for (const { other } of neighbors.get(copy)!) overlap.set(other, (overlap.get(other) ?? 0) + 1)
  }
  function nextCopy() {
    let best: string | undefined
    for (const copy of unchecked) {
      if (!members.size || members.has(copy)) return copy
      if (used + cost(copy) > SEMANTIC_BATCH_TOKEN_BUDGET) continue
      if (best === undefined || (overlap.get(copy) ?? 0) > (overlap.get(best) ?? 0)) best = copy
    }
    return best
  }
  // 装得下一批时必查批数只由必查记忆和必带组合决定：记忆先全部放进来，它们的其他候选等必带组合放完再按分数补空位。
  const selfChecks = [...unchecked]
  if (!needsSeveral) {
    for (const copy of selfChecks) addSelf(copy)
    unchecked.clear()
  }
  // 必查档的候选只补空位：这一批里的必查记忆和必带组合两端，按分数补它们还没比过、另一端也放得下的候选。
  const anchors = new Set([...selfChecks, ...required.flatMap(p => [p.left, p.right])])
  function fillRequired() {
    const related = [...members].filter(copy => anchors.has(copy)).flatMap(copy => neighbors.get(copy)!).sort((a, b) => a.rank - b.rank)
    for (const { copy, other } of related) {
      if (!covered(copy, other) && used + cost(other) <= SEMANTIC_BATCH_TOKEN_BUDGET) add(other)
    }
  }
  while (unchecked.size) {
    const copy = nextCopy()
    if (copy === undefined) {
      flush({ kind: 'required' })
      overlap.clear()
      continue
    }
    unchecked.delete(copy)
    addSelf(copy)
    if (isCheckupOversized(cost(copy))) continue
    for (const { other } of neighbors.get(copy)!) {
      if (needsSeveral && !unchecked.has(other)) continue
      if (used + cost(other) <= SEMANTIC_BATCH_TOKEN_BUDGET) addSelf(other)
    }
  }
  if (needsSeveral) flush({ kind: 'required' })

  // 候选已经保证两端合计不超预算。换批时一起放，顺带同屏的组合也从后续计划里扣掉。
  function packPairs(pairs: readonly (Pair | Refresh)[], kind: BatchPriority['kind']) {
    let oldest = Infinity
    function finish() {
      if (kind === 'required') fillRequired()
      flush(kind === 'refresh' ? { kind, checkedAt: oldest } : { kind })
      oldest = Infinity
    }
    for (const p of pairs) {
      const { left, right } = p
      if (covered(left, right) || (members.has(left) && members.has(right))) continue
      const needed = extra(left) + (left === right ? 0 : extra(right))
      if (used + needed > SEMANTIC_BATCH_TOKEN_BUDGET) finish()
      if ('checkedAt' in p) oldest = Math.min(oldest, p.checkedAt)
      add(left)
      add(right)
      if (kind !== 'pending') continue
      // 两端按同一份优先级带同伴，副本键的先后不影响谁占最后的空位。
      const related = neighbors.get(left)!.concat(neighbors.get(right)!).sort((a, b) => a.rank - b.rank)
      for (const { copy, other } of related) {
        if (used + cost(other) <= SEMANTIC_BATCH_TOKEN_BUDGET && !covered(copy, other)) add(other)
      }
    }
    finish()
  }
  packPairs(required, 'required')
  packPairs(pending, 'pending')
  packPairs(refresh, 'refresh')
  return batches.map(({ members, ...priority }) => ({ ...priority, records: [...members].map(copy => copies.get(copy)!.record) }))
}

/** 轮名用作用域标准键。每批的 cost 是配好规则后整份提示词的估算输入。 */
export interface CheckupBatchRound {
  round: string
  lastCompletedAt: number | null
  batches: readonly (BatchPriority & { cost: number })[]
}

type Stage = BatchPriority['kind'] | 'cross-ws'

/**
 * 各轮必查轮流发，接着排跨项目比较，再轮流发待比，最后刷新。只有前三档能享受整次首批豁免。
 * 步骤下标对应传入的轮内批。stoppedAt 是首个放不下的批所在档，全部排下为 null。
 * 仅必查和跨项目比较没排完算到上限，其余两档不影响整次做完。
 */
export function planCheckupRun(input: {
  rounds: readonly CheckupBatchRound[]
  crossWs?: { cost: number; isHit: boolean }
  cap: number
}): { steps: PlanStep[]; stoppedAt: Stage | null; isCapped: boolean } {
  const rounds = [...input.rounds].sort((a, b) => compareRoundKeys({ key: a.round, lastCompletedAt: a.lastCompletedAt }, { key: b.round, lastCompletedAt: b.lastCompletedAt }))
  const queue: Array<{ stage: Stage; cost: number; step: PlanStep }> = []
  function alternate(stage: 'required' | 'pending') {
    const lists = rounds.map(r => r.batches.flatMap((b, index) => b.kind === stage ? [{
      stage, cost: b.cost, step: { kind: 'batch' as const, round: r.round, index, isRefresh: false },
    }] : []))
    for (let i = 0; lists.some(list => list.length > i); i++) {
      for (const list of lists) if (list[i]) queue.push(list[i])
    }
  }
  alternate('required')
  if (input.crossWs && !input.crossWs.isHit) {
    queue.push({ stage: 'cross-ws', cost: input.crossWs.cost, step: { kind: 'cross-ws' } })
  }
  alternate('pending')
  const refresh = rounds.flatMap(r => r.batches.flatMap((b, index) => b.kind === 'refresh' ? [{
    stage: b.kind, cost: b.cost, checkedAt: b.checkedAt, step: { kind: 'batch' as const, round: r.round, index, isRefresh: true },
  }] : []))
  for (const item of refresh.sort((a, b) => a.checkedAt - b.checkedAt)) queue.push(item)
  const steps: PlanStep[] = []
  let spent = 0
  for (const { stage, cost, step } of queue) {
    if ((steps.length > 0 || stage === 'refresh') && spent + cost > input.cap) {
      return { steps, stoppedAt: stage, isCapped: stage === 'required' || stage === 'cross-ws' }
    }
    steps.push(step)
    spent += cost
  }
  return { steps, stoppedAt: null, isCapped: false }
}
