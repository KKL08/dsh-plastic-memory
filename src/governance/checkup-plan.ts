import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { MemoryRecord } from '../record-schema.ts'
import type { CheckupCacheRow } from '../storage/checkup-cache.ts'
import { GLOBAL_SCOPE_KEY, scopeKey, type Scope } from '../scope.ts'
import { uncheckedCount, type CheckupCoverage } from '../gui/contract.ts'
import type { BatchRules } from './rule-routing.ts'
import type { InstructionRule } from './instruction-rules.ts'
import { instructionText, type InstructionTarget } from './instructions.ts'
import { findingKey, type SemanticLlm } from './semantic-scan.ts'
import type { CrossWsDuplicate } from './cross-ws.ts'
import { findingSchema, type BaselineTarget, type Finding } from './schema.ts'
import { copyKey, parseCopyKey, scanContentFingerprint, scanLineFingerprint, scopeKeyOf } from './changeset.ts'

/**
 * 增量体检的纯函数：判断上下文、批的键、库里一行算不算命中、发哪些批（顺序、上限、刷新）、覆盖、发布的发现、收尾表。不碰磁盘、不调模型。
 *
 * 体检照现在的方式把记忆分批交给模型（planSemanticBatches 不变）。成员和判断上下文都没变的批不再发，用上次存下的结论。
 * 一批由它的成员（每条记忆的副本身份和扫描指纹）和判断上下文认出来，和批内顺序无关。
 */

const sha1 = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex')

/**
 * 一批判断上下文里指令文件的状态，三种互斥：没有、取不到、有来源（带这一批的摘要，这一批一条都没带出也是这一种）。
 * 摘要只含这一批最终带出的规则段原文、每条带出规则的规则号和身份（层、文件、规则）、带出规则所在文件的读取状态和去重关系，
 * 以及规则段为空时是不是「有可外发的规则、这一批一条没挑出」（提示词另有一句说明，和文件里本来没有规则的不同）。
 * 路由与否、没带上的规则、宿主渲染文本都不在内：这些不变时键不变，任一变了键就变。
 */
export type InstructionState = 'none' | 'unavailable' | `rules:${string}`

export function instructionState(rules: BatchRules): InstructionState {
  if (rules.kind !== 'found') return rules.kind
  const { text, targets, isNothingPicked } = rules.prompt
  const files = [...new Set(targets.map(t => t.source))]
  return `rules:${sha1([text, targets.map(t => [t.id, t.source.layer, t.source.file, t.rule.ruleId]), files.map(f => [f.file, f.read, f.keeper]), isNothingPicked === true])}`
}

/**
 * 判断上下文：提示词版本、提供方、模型、推理强度（拿不到取空串）、指令文件状态。任一项变了，按旧上下文查出的结论不再直接用。
 * 跨项目比较不看指令文件，instructions 给 null。
 */
export function checkContext(promptVersion: number, llm: Pick<SemanticLlm, 'provider' | 'model' | 'reasoningEffort'>, instructions: InstructionState | null): string {
  const m = modelContext(promptVersion, llm)
  return JSON.stringify([m.promptVersion, m.provider, m.model, m.reasoningEffort, ...(instructions === null ? [] : [instructions])])
}

/** 批的一个成员：副本身份（changeset.ts copyKey，作用域取预读实际选中的那份）和它的记忆行指纹（changeset.ts scanLineFingerprint）。 */
export type BatchMember = readonly [copy: string, fingerprint: string]

/** 一批的成员，按副本身份排序：批内顺序不影响批的键。 */
export function batchMembers(records: readonly MemoryRecord[]): BatchMember[] {
  return records
    .map((r): BatchMember => [memberCopyKey(r), scanLineFingerprint(r)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * 一个冲突的各成员此刻的内容指纹（副本身份 → 指纹，同批的成员）：挂账和结清（两条都留、标记误报、纵向的保留记忆、按方案改写）时记在待决条目上，
 * 再报同一冲突时它和冲突指纹都没变才算裁决过（见 governance/decisions.ts upsert）。只换出处、改动性质的补证不算变。
 */
export function memberScanFingerprints(records: readonly MemoryRecord[]): Record<string, string> {
  return Object.fromEntries(records.map(r => [memberCopyKey(r), scanContentFingerprint(r)]))
}

/** 一条记忆的副本身份。 */
export function memberCopyKey(r: Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>): string {
  return copyKey({ scopeKey: scopeKeyOf(r), memoryId: r.id })
}

/** 副本身份里的记忆 id；认不出（不是这里写的形状）为 undefined。 */
export function memberIdOf(copy: string): string | undefined {
  return parseCopyKey(copy)?.memoryId
}

/**
 * 普通语义批的键前缀：带提示词版本。沿用、命中、覆盖只认当前前缀的行，旧版本写下的行（它的判断口径、过滤都不同）这一轮当没有。
 * 不按时间认：旧进程仍可能写下时间更新的旧版行。跨项目比较的键不带它。
 */
export function semanticKeyPrefix(promptVersion: number): string {
  return `semantic-v${promptVersion}:`
}

/** 批的键：判断上下文加排好序的成员。 */
export function batchKey(ctx: string, members: readonly BatchMember[]): string {
  return sha1([ctx, [...members].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))])
}

// —— 库里的行 ——

/** 跨项目比较那一轮的键。 */
export const CROSS_WS_ROUND = 'cross-ws'

/** 一轮的键：范围的标准键（全局 `global`，项目为路径）。 */
export function roundOf(scope: Scope): string {
  return scopeKey(scope)
}

const modelContextSchema = z.object({ promptVersion: z.number(), provider: z.string(), model: z.string(), reasoningEffort: z.string() })

/** 一次调用的模型上下文：判断上下文（checkContext）里除指令文件状态之外的部分，拿不到的取空串。 */
export type ModelContext = z.infer<typeof modelContextSchema>

export function modelContext(promptVersion: number, llm: Pick<SemanticLlm, 'provider' | 'model' | 'reasoningEffort'>): ModelContext {
  return { promptVersion, provider: llm.provider ?? '', model: llm.model ?? '', reasoningEffort: llm.reasoningEffort ?? '' }
}

const rowRuleSchema = z.object({ layer: z.string(), file: z.string(), ruleId: z.string(), digest: z.string() })

/**
 * 一行带出的一条规则：层、文件、规则的内容标识（ruleId），和发给模型的那段文字的摘要（ruleDigest）。
 * 不存整轮的顺序号 R<n>：文件里插删一条规则，后面的顺序号全变，规则本身没变。
 */
export type RowRule = z.infer<typeof rowRuleSchema>

/**
 * 一条规则发给模型的文字的摘要：遮盖后的标题路径加遮盖后的规则正文（和 instructions.ts ruleSectionLine 写进提示词的两段相同，不含顺序号）。
 * 正文、标题路径任一变了摘要就变；规则身份 ruleId 只看归一后的正文，标题路径变了它不变，所以另存这个摘要。
 */
export function ruleDigest(rule: InstructionRule): string {
  return sha1([instructionText(rule.headings.join(' / ')), instructionText(rule.text)])
}

/** 一条带出的规则写进行里的样子。 */
export function rowRule(t: InstructionTarget): RowRule {
  return { layer: t.source.layer, file: t.source.file, ruleId: t.rule.ruleId, digest: ruleDigest(t.rule) }
}

/** 一批最终带出的规则清单（发给模型的那些，按规则段里的顺序）；没有指令文件、层取不到为空。 */
export function rowRules(rules: BatchRules): RowRule[] {
  return rules.kind === 'found' ? rules.prompt.targets.map(rowRule) : []
}

/**
 * 一批被挤掉的规则清单：路由装包时该带、因同批合起来超限没装下的（rule-routing.ts MissedRules 的必带和其余）。
 * 记下它才分得清「被挤掉」和「本不该带」：前者这条记忆照样算查过，只标截断。
 * 不路由时为空：全带装法的「没装下」是链在截断点之后的全部规则，和同批其他成员无关；记进来会让之后路由时
 * 从没和这条记忆一起发过的规则也算覆盖到。
 */
export function missedRules(rules: BatchRules, isRouted: boolean): RowRule[] {
  return isRouted && rules.kind === 'found' ? [...rules.missed.required, ...rules.missed.others].map(rowRule) : []
}

const rowConclusionSchema = z.object({
  findings: z.array(findingSchema), model: modelContextSchema, rules: z.array(rowRuleSchema), missed: z.array(rowRuleSchema), scanStartedAt: z.number(),
})

/**
 * 普通轮一行的结论：这一批的发现、这次调用的模型上下文、带出的和被挤掉的规则清单、写它的那次体检的开始时刻。
 * 后几样让这一行能脱离批的键，单独当证据用（见 checkup-evidence.ts）；体检开始时刻用来分辨两行是不是同一次体检写的。
 * 旧版本写的行结论是发现的数组，过不了这里的校验；这里写的对象也过不了旧版本的校验。两边都当没有，库不用删。
 */
export type RowConclusion = z.infer<typeof rowConclusionSchema>

/** 普通轮一行（结构校验过的）。 */
export type FindingsRow = CheckupCacheRow & { result: RowConclusion }
/** 跨项目比较一行的结论：它自己的结果结构。 */
export type CrossWsRow = CheckupCacheRow & { result: CrossWsDuplicate[] }

const crossWsDuplicatesSchema = z.array(z.object({ topic: z.string(), workspaces: z.array(z.string()), suggestion: z.string(), memoryIds: z.array(z.string()).optional(), promote: z.string().optional() }))

/** 普通轮的行过结构校验：结论是 RowConclusion，每条发现引用的记忆 id 都在这一行的成员里。过不了的不要。 */
export function findingsRows(rows: readonly CheckupCacheRow[]): FindingsRow[] {
  return rows.flatMap((row) => {
    const parsed = rowConclusionSchema.safeParse(row.result)
    if (!parsed.success) return []
    const ids = new Set(row.members.map(([copy]) => memberIdOf(copy)))
    return parsed.data.findings.every(f => f.memoryIds.length > 0 && f.memoryIds.every(id => ids.has(id))) ? [{ ...row, result: parsed.data }] : []
  })
}

/** 跨项目比较的行过结构校验：结论是它自己的结果结构，每条主题非空、涉及至少两个项目，且都在这一行的成员里。过不了的不要。 */
export function crossWsRows(rows: readonly CheckupCacheRow[]): CrossWsRow[] {
  return rows.flatMap((row) => {
    const parsed = crossWsDuplicatesSchema.safeParse(row.result)
    if (!parsed.success) return []
    const scopes = new Set(row.members.map(([scope]) => scope))
    const isValid = parsed.data.every(d => d.topic.length > 0 && d.workspaces.length >= 2 && d.workspaces.every(w => scopes.has(w)))
    return isValid ? [{ ...row, result: parsed.data }] : []
  })
}

/** 成员一样（都按副本身份排好序）。 */
function sameMembers(a: readonly BatchMember[], b: readonly BatchMember[]): boolean {
  return a.length === b.length && a.every(([copy, fp], i) => b[i]![0] === copy && b[i]![1] === fp)
}

/** 一行算不算这一批的命中：键相等、成员和这一批一致（结构校验已过）、检查时刻不早于这一轮的全部重查时刻（没有当 0）。 */
export function isHit(row: CheckupCacheRow | undefined, batch: { key: string; members: readonly BatchMember[] }, recheckBefore: number): boolean {
  return row !== undefined && row.key === batch.key && sameMembers(row.members, batch.members) && row.checkedAt >= recheckBefore
}

// —— 计划 ——

/** 整次体检的 token 上限暂定值（配置 governance.scan.tokenCap）。 */
export const SCAN_TOKEN_CAP_DEFAULT = 200_000

/** 命中但查得早于这么久的批，预算有余时刷新一次。 */
export const REFRESH_AFTER_MS = 30 * 86_400_000

/** 配置的上限：正的有限数才用；否则用默认值，isInvalid 告诉调用方记日志。 */
export function resolveTokenCap(raw: unknown): { cap: number; isInvalid: boolean } {
  if (raw === undefined) return { cap: SCAN_TOKEN_CAP_DEFAULT, isInvalid: false }
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? { cap: raw, isInvalid: false } : { cap: SCAN_TOKEN_CAP_DEFAULT, isInvalid: true }
}

export type PlanStep =
  | { kind: 'batch'; round: string; index: number; isRefresh: boolean }
  | { kind: 'cross-ws' }

/** 轮的先后：上次做完得早的在前，没做完过的最前；同时刻全局轮在前，其余按作用域键。key 是作用域标准键。 */
export function compareRoundKeys(a: { key: string; lastCompletedAt: number | null }, b: { key: string; lastCompletedAt: number | null }): number {
  const at = (r: { lastCompletedAt: number | null }) => r.lastCompletedAt ?? -Infinity
  if (at(a) !== at(b)) return at(a) - at(b)
  if ((a.key === GLOBAL_SCOPE_KEY) !== (b.key === GLOBAL_SCOPE_KEY)) return a.key === GLOBAL_SCOPE_KEY ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

// —— 一轮的结果：覆盖、发布、收尾 ——

/** 整次体检停在哪（这一轮是否被它影响见 coverageOf）。 */
export type RunStop = 'done' | 'cap' | 'batch-failed' | 'model-unavailable'

/** 一轮里的一批这次的情况：成员、命中的行（isHit 为真的才给）、这次发了没有和成没成。 */
export interface BatchOutcome {
  members: readonly BatchMember[]
  hit: CheckupCacheRow | undefined
  sent?: 'ok' | 'failed'
}

/** 这一批这次有有效结果：命中，或这次查成功。 */
export function isBatchValid(b: BatchOutcome): boolean {
  return b.sent === 'ok' || b.hit !== undefined
}

/**
 * 这份副本和这条规则一起查过：有一个有效（isBatchValid）、身份可靠（isReliable）的批，成员里有这份副本，且这一批最终带出的规则里有这条规则。
 * 候选、必带清单、整轮带出的集合都不算证据；命中的批按这一轮的输入重新算出的带出集合认（键相等保证和当时发出的一样）。
 * 返回那一批；没有为 undefined。清账的「一起检查过、没再报」和「内容相同的文件一起检查过」都按它判。
 */
export function checkedTogether<B extends BatchOutcome & { rules: BatchRules }>(
  batches: readonly B[], copy: string, target: Pick<BaselineTarget, 'layer' | 'file' | 'ruleId'>, isReliable: (b: B) => boolean,
): B | undefined {
  return batches.find(b => isBatchValid(b) && isReliable(b) && b.members.some(([c]) => c === copy)
    && b.rules.kind === 'found' && b.rules.prompt.targets.some(t => t.source.layer === target.layer && t.source.file === target.file && t.rule.ruleId === target.ruleId))
}

/**
 * 一轮的覆盖（口径见 gui/contract.ts checkupCoverageSchema）。history 是库里这一轮全部过了结构校验的行，库这次读不了为 undefined。
 * 未查按副本算，发送失败按批算。待比批失败照常记失败，不把已经查过的成员算成未查。
 */
export function coverageOf(input: {
  isReadComplete: boolean
  baseline: CheckupCoverage['baseline']
  total: number
  globalTotal?: number
  batches: readonly BatchOutcome[]
  /** 缺自身检查的副本及其当前指纹。 */
  missingSelf: ReadonlyMap<string, string>
  /** 缺自身检查或必带组合的副本，两端重复只算一次。 */
  unresolved: ReadonlySet<string>
  /** 仍能证明自身检查、组合或现行发现的历史行，不含本次新写的行。 */
  used: readonly CheckupCacheRow[]
  pairs?: CheckupCoverage['pairs']
  history: readonly CheckupCacheRow[] | undefined
  runStop: RunStop
}): CheckupCoverage {
  const { batches, history, missingSelf, unresolved, used } = input
  const checked = new Set(batches.flatMap(b => (b.sent === 'ok' ? b.members.map(([copy]) => copy) : [])))
  let never = 0
  let changed = 0
  let awaiting = unresolved.size - missingSelf.size
  for (const [copy, fp] of missingSelf) {
    const seen = history?.flatMap(row => row.members.filter(([c]) => c === copy).map(([, f]) => f)) ?? []
    if (seen.includes(fp)) awaiting++
    else if (seen.length > 0) changed++
    else never++
  }
  const isAttempted = batches.some(b => b.sent !== undefined)
  const stopped: CheckupCoverage['stopped'] = batches.some(b => b.sent === 'failed') ? input.runStop
    : unresolved.size === 0 ? 'done'
      : input.runStop === 'model-unavailable' ? input.runStop
        : !isAttempted ? 'not-reached'
          : input.runStop === 'done' ? 'cap' : input.runStop
  return {
    isReadComplete: input.isReadComplete,
    baseline: input.baseline,
    total: input.total,
    ...(input.globalTotal !== undefined ? { globalTotal: input.globalTotal } : {}),
    checkedNow: checked.size,
    ...(history === undefined ? { never: never + changed + awaiting, changed: 0, awaiting: 0, isHistoryUnknown: true as const } : { never, changed, awaiting }),
    ...(input.pairs && { pairs: input.pairs }),
    oldestCheckedAt: used.length > 0 ? Math.min(...used.map(row => row.checkedAt)) : null,
    stopped,
  }
}

/**
 * 沿用的发现：库里这一轮不算有效的行（键不在 currentKeys 里，或被全部重查作废）里的发现，以及有效行里涉及暂时读不到的成员或规则变化后还没重查的发现。
 * 它引用的每条记忆现在的扫描指纹等于那一行记的（currentOf 返回 'unread' 的是范围读不全时读不到的，算相等），并且至少有一条
 * 这次没有结果（在 unresolved 里，或读不到）；查得更晚的行已经查过这组记忆（成员指纹和现在一致）的，旧行里的发现不再沿用。
 * 沿用的只进视图，不重新挂账。
 */
export function carriedFindings(input: {
  rows: readonly FindingsRow[]
  currentKeys: ReadonlySet<string>
  recheckBefore: number
  /** 一份副本现在的扫描指纹（过了语义检查准入的）；读不全时读不到的为 'unread'；没有了（删了、过期了）为 undefined。 */
  currentOf: (copy: string) => string | 'unread' | undefined
  /** 这次没有拿到有效结果的副本。 */
  unresolved: ReadonlySet<string>
  /** 有效行里的规则变了，且所涉记忆自身还没拿到新结果。 */
  isRulePending: (row: FindingsRow, copy: string, target: BaselineTarget) => boolean
  /** 这次查成功的各批成员：库里读来的行看不到它们。 */
  checkedNow: readonly (readonly BatchMember[])[]
}): Finding[] {
  const out: Finding[] = []
  const isCurrent = (copy: string, fp: string) => {
    const now = input.currentOf(copy)
    return now === 'unread' || now === fp
  }
  // 更新的行或这次查成功的批查过同一组记忆（成员指纹和现在一致）：更旧的行里关于它们的发现已被那次检查取代
  const hasAll = (members: readonly BatchMember[], copies: readonly string[]) =>
    copies.every(copy => members.some(([c, fp]) => c === copy && isCurrent(c, fp)))
  const isSuperseded = (row: FindingsRow, copies: readonly string[]) =>
    input.checkedNow.some(members => hasAll(members, copies))
    || input.rows.some(newer => newer.checkedAt > row.checkedAt && hasAll(newer.members, copies))
  for (const row of input.rows) {
    const isCurrentRow = input.currentKeys.has(row.key) && row.checkedAt >= input.recheckBefore
    const copyOf = new Map<string, readonly [string, string]>()
    for (const member of row.members) {
      const id = memberIdOf(member[0])
      if (id !== undefined && !copyOf.has(id)) copyOf.set(id, member)
    }
    for (const f of row.result.findings) {
      const refs = f.memoryIds.map(id => copyOf.get(id)!)
      // 有效行逐条复核，不能因为同批里有别的记忆待查，就把整行的发现都沿用。
      const hasUnread = refs.some(([copy]) => input.currentOf(copy) === 'unread')
      if (isCurrentRow && !hasUnread) {
        if (!f.baselineTarget || !input.isRulePending(row, refs[0]![0], f.baselineTarget)) continue
      }
      const isSame = refs.every(([copy, fp]) => isCurrent(copy, fp))
      const isPending = hasUnread || refs.some(([copy]) => input.unresolved.has(copy))
      if (isSame && isPending && !isSuperseded(row, refs.map(([copy]) => copy))) out.push(f)
    }
  }
  return out
}

/** 视图里的发现：各批有效结果的发现在前，沿用的在后，同一发现（类型、涉及的记忆、基线出处）只留一条。 */
export function publishedFindings(valid: readonly (readonly Finding[])[], carried: readonly Finding[]): Finding[] {
  const seen = new Set<string>()
  const out: Finding[] = []
  for (const f of [...valid.flat(), ...carried]) {
    const key = findingKey(f)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(f)
  }
  return out
}

/**
 * 收尾表（界面手动和自动体检；完成记录由体检核心按它写）。从上到下取第一条命中的：
 * model-unavailable 模型用不了；failed 有批失败或提交前的存储步骤失败；read-incomplete 范围读不全；
 * not-reached 有没命中的批但一批都没轮到；capped 到上限停下、还有没有效结果的批；complete 其余（全覆盖、本来没有要查的、
 * 只因指令文件取不到或被截断不算全覆盖、只剩刷新没轮到）。
 */
export type ClosingRow = 'model-unavailable' | 'failed' | 'read-incomplete' | 'not-reached' | 'capped' | 'complete'

export function closingRow(c: CheckupCoverage, isStorageFailed: boolean): ClosingRow {
  if (c.stopped === 'model-unavailable') return 'model-unavailable'
  if (c.stopped === 'batch-failed' || isStorageFailed) return 'failed'
  if (!c.isReadComplete) return 'read-incomplete'
  if (c.stopped === 'not-reached') return 'not-reached'
  return uncheckedCount(c) > 0 ? 'capped' : 'complete'
}

/** 这一行写不写完成记录。 */
export function isCompletionRow(row: ClosingRow): boolean {
  return row === 'capped' || row === 'complete'
}
