import type { MemoryRecord } from '../record-schema.ts'
import { maskSecretSurface, maskSecrets } from '../secrets.ts'
import { sameScope, scopeOfLedger, type Scope } from '../scope.ts'
import type { PendingDecision } from '../governance/schema.ts'
import { isDraftAdoptable } from '../tools/dreams-review.ts'
import { isDrillProposalAdoptable } from '../tools/dreams-drill.ts'

/**
 * 从一条记忆梦境批次展开成稿（同步、不读存储）：能不能采纳、出界面前的遮盖、归哪些范围都在这里定，
 * 待处理视图（views.ts）和运行报告（dreams-report.ts）都按它给，两边不另写一份。
 */

/** 按作用域 + id 取一条记忆（任何状态），这次没读到的为 undefined。调用方先把 draftLookupScopes 列出的范围读好。 */
export type RecordAt = (scope: Scope, memoryId: string) => MemoryRecord | undefined

/** 这个范围这次读全了：没有读不出的文件、读不了的目录。读不全时找不到一条，不能说它不在了。 */
export type IsScopeComplete = (scope: Scope) => boolean

/**
 * 稿作用的那条记忆：所在范围，读到时带名字、正文（已遮盖）和类型。
 * isGone：它已经不在了，即所在范围读全了也找不到，或读到的不是当前那份（已进最近删除、被取代）；所在范围有文件读不出时找不到不算。
 */
export interface DraftTarget { memoryId: string; scope: Scope; name?: string; original?: string; type?: string; isGone?: true }

/**
 * 展开后的一份稿。itemId 是采纳、忽略时认它的引用，同 source 一起交给 review-drafts（上一版写的下钻稿没有 id）；
 * kind 是采纳动作（回看补记：create、corroborate、update、recovered）或稿的种类（下钻：refine、recovered，开放取值）。
 * index：在条目上的位置（回看补记是 items 的下标，下钻是 proposals 的下标），报告按它对回原项。
 * 文字已遮盖：回看补记的 name、summary、content 是稿的；下钻稿的 name 是目标那条的名字（读不到时没有），content、summary 是稿带的。
 * scopes：运行所在的范围和目标所在的范围，去重，运行的在前（关系判断里的那条不算目标）。
 */
export type ExpandedDraft = {
  index: number
  kind: string
  isAdoptable: boolean
  runScope: Scope
  scopes: Scope[]
  content: string
  target: DraftTarget | undefined
} & (
  | {
    source: 'review'; itemId: string; name: string; summary: string; type: string; reason?: string; conversationAt?: number
    /** 关系判断里的那条已有记忆（relation 开放取值）：所在范围，读到时带名字（已遮盖）。 */
    related: { memoryId: string; scope: Scope; relation: string; name?: string } | undefined
  }
  | { source: 'drill'; itemId: string | undefined; name: string | undefined; summary: string | undefined }
)

/** 一条批次条目上要读哪些范围才取得到稿的目标（含新建稿关系判断里的那条）：运行所在的范围，加各稿记下的目标范围。 */
export function draftLookupScopes(entry: PendingDecision): Scope[] {
  const out: Scope[] = []
  const add = (scope: Scope) => { if (!out.some(s => sameScope(s, scope))) out.push(scope) }
  const label = entry.workspaces?.[0]
  if (label !== undefined) add(scopeOfLedger(label))
  for (const i of entry.sessionReview?.items ?? []) {
    const ref = i.draft?.update ?? i.draft?.recover
    if (ref) add(scopeOfLedger(ref.scopeKey))
    if (i.draft?.adopt.kind === 'corroborate') add(scopeOfLedger(i.draft.adopt.scopeKey))
    if (i.target !== undefined) add(scopeOfLedger(i.target.scopeKey))
  }
  for (const p of entry.drillDown?.proposals ?? []) if (p.basis !== undefined) add(scopeOfLedger(p.basis.scopeKey))
  return out
}

/**
 * 一条记忆梦境批次上的全部稿，不管处理过没有：回看补记里带稿的条目（按 items 的先后），然后是下钻稿（按 proposals 的先后）。
 * 条目没有记运行所在的范围时没有稿。下钻稿的目标按出稿时记下的依据（basis）所在的范围认，没有依据的旧稿按运行所在的范围。
 * isRestored：这次运行所在的那一串已还原（运行前快照的说明上有 restoredAt），它的稿都不能采纳。
 */
export function expandDreamDrafts(entry: PendingDecision, recordAt: RecordAt, isScopeComplete: IsScopeComplete, isRestored: boolean): ExpandedDraft[] {
  const label = entry.workspaces?.[0]
  if (label === undefined) return []
  const runScope = scopeOfLedger(label)
  const targetOf = (memoryId: string, scope: Scope): DraftTarget => {
    const r = recordAt(scope, memoryId)
    if (r === undefined) return isScopeComplete(scope) ? { memoryId, scope, isGone: true } : { memoryId, scope }
    const target = { memoryId, scope, name: maskSecretSurface(r).name, original: maskSecrets(r.content), type: r.type }
    return r.status === 'active' ? target : { ...target, isGone: true }
  }
  const relatedOf = ({ memoryId, scopeKey, relation }: { memoryId: string; scopeKey: string; relation: string }) => {
    const { scope, name } = targetOf(memoryId, scopeOfLedger(scopeKey))
    return { memoryId, scope, relation, ...(name !== undefined ? { name } : {}) }
  }
  const scopesOf = (target: DraftTarget | undefined) => (target === undefined || sameScope(target.scope, runScope) ? [runScope] : [runScope, target.scope])
  const review = (entry.sessionReview?.items ?? []).flatMap((item, index): ExpandedDraft[] => {
    const { draft } = item
    if (draft === undefined) return []
    const { update, recover, adopt } = draft
    const ref = update ?? recover ?? (adopt.kind === 'corroborate' ? adopt : undefined)
    const target = ref ? targetOf(ref.memoryId, scopeOfLedger(ref.scopeKey)) : undefined
    const kind = update ? 'update' : recover ? 'recovered' : adopt.kind
    const type = (update || recover ? target?.type : undefined) ?? draft.type
    const times = draft.evidence.flatMap(e => e.at ?? [])
    const { name, summary, content } = maskSecretSurface({
      name: update?.name ?? (update || recover ? target?.name : undefined) ?? draft.name,
      summary: update?.summary ?? draft.summary, content: update?.content ?? draft.content, tags: [],
    })
    const related = item.target === undefined ? undefined : relatedOf(item.target)
    return [{
      source: 'review', itemId: item.id, index, kind, isAdoptable: isDraftAdoptable(item, entry, isRestored),
      runScope, scopes: scopesOf(target), name, summary, content, type, target,
      ...(update?.reason !== undefined ? { reason: maskSecrets(update.reason) } : {}),
      ...(times.length ? { conversationAt: Math.max(...times) } : {}), related,
    }]
  })
  const drill = (entry.drillDown?.proposals ?? []).map((p, index): ExpandedDraft => {
    const target = targetOf(p.memoryId, p.basis === undefined ? runScope : scopeOfLedger(p.basis.scopeKey))
    return {
      source: 'drill', itemId: p.id, index, kind: p.kind, isAdoptable: isDrillProposalAdoptable(p, entry, isRestored),
      runScope, scopes: scopesOf(target), name: target.name,
      summary: p.summary === undefined ? undefined : maskSecrets(p.summary), content: maskSecrets(p.content), target,
    }
  })
  return [...review, ...drill]
}
