import type { MemoryRecord } from '../record-schema.ts'
import { anchorTerms } from '../search/ranking.ts'
import { GLOBAL_SCOPE_KEY, ledgerLabel, type Scope } from '../scope.ts'
import { ruleMatchText } from './instruction-rules.ts'
import {
  INSTRUCTION_MAX_BYTES, isFileClearable, numberedRules, ruleSectionHeader, ruleSectionLine,
  type InstructionFiles, type InstructionPrompt, type InstructionSource, type InstructionTarget, type NumberedFile,
} from './instructions.ts'
import { meaningfulTerms } from './session-review.ts'
import { copyKey } from './changeset.ts'
import { verticalOwner } from './decisions.ts'
import type { BaselineTarget, Finding, PendingDecision } from './schema.ts'

/**
 * 体检每批带哪些规则条：规则少时全带（兼容装法，见 instructions.ts prepareInstructionFiles）；规则多时每批只带这一批记忆
 * 词面上可能相关的规则（入选），加上必带的规则（已挂账的、库里旧发现指向的）。纯函数：不读盘、不加载词典分词，账本和历史行由调用方读好传入。
 * 只读传进来的指令来源，不改它们：完整的 files 还要留给例外表同步、处理建议和规则存在性判断。
 */

/**
 * 这一轮全部可外发规则写出来的字节数不超过它就不路由，全带。暂定 16 KiB：全带也只占一条链上限（65536）的四分之一，
 * 挑选省下的 token 不值得冒漏带的风险。
 */
export const ROUTE_MIN_BYTES = 16_384

/** 每份副本、每层按交集分数取前几名。暂定 8：同分、锚点、必带都可以超出它，它不是一批最终条数的上限。 */
export const ROUTE_TOP_K = 8

/** 一批没带上的规则：必带的、其余的（路由时是入选了没装下的；全带时是装不下的全部可外发规则）。非空时这一轮的覆盖算只查了一部分。 */
export interface MissedRules {
  required: readonly InstructionTarget[]
  others: readonly InstructionTarget[]
}

/**
 * 一批的规则条准备结果：发出、解析、命中、清账、覆盖都用这一份，不各自重算。
 * found 的 prompt 是这一批最终带出的规则段（文本和 targets 一一对应，规则号是整轮统一编号）；没有指令文件、层取不到时没有规则段。
 */
export type BatchRules =
  | { kind: 'none' }
  | { kind: 'unavailable' }
  | { kind: 'found'; prompt: InstructionPrompt; missed: MissedRules }

/** 发给模型的规则段：有来源时是这一批最终带出的那段，没有指令文件、层取不到为 null。 */
export function rulePrompt(rules: BatchRules): InstructionPrompt | null {
  return rules.kind === 'found' ? rules.prompt : null
}

/** 这一批有没带上的规则（必带或其余）。 */
export function hasMissedRules(rules: BatchRules): boolean {
  return rules.kind === 'found' && (rules.missed.required.length > 0 || rules.missed.others.length > 0)
}

/** 这一轮没路由的原因：规则少、调用方不让（全部重查没做完）、必带算不出来（账本或历史行读不全）、路由计算抛错。 */
export type RouteFallback = 'small' | 'disallowed' | 'required-unknown' | 'error'

/**
 * 全量大小：这一轮可外发的全部规则（读全、不是被去重的文件里的）按最终格式写出来的 UTF-8 字节数，两条链合计，不经上限截断。
 * 每份至少有一条规则的文件计一个抬头；规则号按整轮统一编号。
 */
export function fullRuleBytes(files: readonly InstructionSource[]): number {
  let total = 0
  for (const { source, rules } of numberedRules(files)) {
    if (!isFileClearable(source) || rules.length === 0) continue
    total += Buffer.byteLength(ruleSectionHeader(source))
    for (const t of rules) total += Buffer.byteLength(ruleSectionLine(t))
  }
  return total
}

/** 记忆一侧参与比对的文字：name、summary、tags（空格连接）、content，换行连接。 */
function memoryMatchText(r: MemoryRecord): string {
  return [r.name, r.summary, r.tags.join(' '), r.content].join('\n')
}

/**
 * 入选：一份副本这一轮选中的规则（规则号 → 交集分数）。分数是记忆和规则两侧实义词集合的交集大小（拉丁字母都小写）。
 * 每层分数大于 0 的规则按（分数降序，发现顺序，文件内顺序）取前 ROUTE_TOP_K 名，和第 K 名同分的全部入选；
 * 不占名额的规则先定出来、不参与排名：记忆文字的锚点词（search/ranking.ts anchorTerms）是规则文字（含标题路径，小写）的子串的，直接入选；
 * required 里的（这份副本的必带，由调用方另行带上）不在结果里。
 * 被去重、读不出的文件不打分。项目轮里的全局记忆只给本项目层的规则打分（它和全局层那一格归全局轮）。
 */
export function selectRules(record: MemoryRecord, numbered: readonly NumberedFile[], scope: Scope, required: ReadonlySet<string> = new Set()): Map<string, number> {
  const text = memoryMatchText(record)
  const terms = meaningfulTerms(text)
  const anchors = anchorTerms(text)
  const out = new Map<string, number>()
  const byLayer = new Map<string, Array<{ id: string; score: number }>>()
  for (const { source, rules } of numbered) {
    if (!isFileClearable(source)) continue
    if (scope.kind === 'workspace' && record.scope === 'global' && source.layer === GLOBAL_SCOPE_KEY) continue
    rules.forEach((t, i) => {
      if (required.has(t.id)) return
      const score = source.terms[i]!.filter(term => terms.has(term)).length
      if (anchors.length > 0 && anchors.some(a => ruleMatchText(t.rule).toLowerCase().includes(a))) {
        out.set(t.id, score)
        return
      }
      if (score === 0) return
      let ranked = byLayer.get(source.layer)
      if (ranked === undefined) byLayer.set(source.layer, ranked = [])
      ranked.push({ id: t.id, score })
    })
  }
  for (const ranked of byLayer.values()) {
    // 稳定排序：同分的保持发现顺序、文件内顺序
    ranked.sort((a, b) => b.score - a.score)
    const cutoff = ranked[Math.min(ROUTE_TOP_K, ranked.length) - 1]!.score
    for (const [i, { id, score }] of ranked.entries()) if (i < ROUTE_TOP_K || score === cutoff) out.set(id, score)
  }
  return out
}

/** 目标规则这一轮落在哪一条：目标文件被去重时转到它的 keeper 上同一规则号的那条；文件读不出、规则已不在文件里为 undefined。 */
function resolveTarget(numbered: readonly NumberedFile[], t: Pick<BaselineTarget, 'layer' | 'file' | 'ruleId'>): InstructionTarget | undefined {
  const at = numbered.find(n => n.source.layer === t.layer && n.source.file === t.file)
  const own = at?.source.keeper === undefined ? at : numbered.find(n => n.source.layer === t.layer && n.source.file === at.source.keeper)
  if (own === undefined || !isFileClearable(own.source)) return undefined
  return own.rules.find(r => r.rule.ruleId === t.ruleId)
}

/** 体检结果库里一行的必带来源：成员（副本身份、行指纹）和发现。 */
export interface HistoryRow {
  members: ReadonlyArray<readonly [string, string]>
  result: readonly Pick<Finding, 'memoryIds' | 'memoryScope' | 'baselineTarget'>[]
}

/**
 * 必带：副本身份 → 规则号。来源两个：
 * a 这一轮自己格子里（verticalOwner 等于这一轮的范围）未决的对规则条条目，记的那份副本在这一轮的输入里；
 * b 库里当前版本前缀的历史行中带规则目标的发现，发现所指的那份副本（作用域加 id）现在的行指纹和那一行记的相同。
 * 指向被去重文件的转到 keeper 上的同一条；规则已不在读全的文件里的不算。
 */
export function requiredRules(input: {
  scope: Scope
  numbered: readonly NumberedFile[]
  entries: readonly PendingDecision[]
  history: readonly HistoryRow[]
  /** 这一轮输入里每份副本现在的行指纹（changeset.ts scanLineFingerprint）。 */
  current: ReadonlyMap<string, string>
}): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const add = (copy: string, t: BaselineTarget) => {
    const target = resolveTarget(input.numbered, t)
    if (target === undefined) return
    let ids = out.get(copy)
    if (ids === undefined) out.set(copy, ids = new Set())
    ids.add(target.id)
  }
  const owner = ledgerLabel(input.scope)
  for (const e of input.entries) {
    const t = e.baselineTarget
    if (e.settled !== undefined || t === undefined || verticalOwner(e.workspaces![0]!, t.layer) !== owner) continue
    const copy = copyKey({ scopeKey: e.workspaces![0]!, memoryId: e.memoryIds[0]! })
    if (input.current.has(copy)) add(copy, t)
  }
  for (const row of input.history) {
    for (const f of row.result) {
      if (f.baselineTarget === undefined) continue
      const copy = copyKey({ scopeKey: f.memoryScope!, memoryId: f.memoryIds[0]! })
      const seen = row.members.find(([c]) => c === copy)?.[1]
      if (seen !== undefined && input.current.get(copy) === seen) add(copy, f.baselineTarget)
    }
  }
  return out
}

/** 有可外发的规则（读全、不是被去重的文件里至少一条）。 */
function hasSendableRules(numbered: readonly NumberedFile[]): boolean {
  return numbered.some(n => isFileClearable(n.source) && n.rules.length > 0)
}

/** 兼容装法的一批（每批相同）：读取器准备好的全带规则段，装不下的可外发规则都记进 others。 */
export function compatRules(files: InstructionFiles): BatchRules {
  if (files.kind !== 'found') return files.kind === 'none' ? { kind: 'none' } : { kind: 'unavailable' }
  const numbered = numberedRules(files.files)
  const carried = new Set(files.prompt.targets.map(t => t.id))
  const others = numbered.flatMap(n => (isFileClearable(n.source) ? n.rules.filter(t => !carried.has(t.id)) : []))
  return { kind: 'found', prompt: withNothingPicked(files.prompt, numbered), missed: { required: [], others } }
}

/** 有可外发规则而这一批一条都没带出时，规则段带上标记（提示词另写一句说明）。 */
function withNothingPicked(prompt: InstructionPrompt, numbered: readonly NumberedFile[]): InstructionPrompt {
  return prompt.targets.length === 0 && hasSendableRules(numbered) ? { ...prompt, isNothingPicked: true } : prompt
}

/** 路由时一条候选：是不是必带、选中它的不同副本数、这些副本的交集分数和。 */
interface Candidate { isRequired: boolean; selectors: number; scoreSum: number }

// 一轮的编号和规则行固定。逐条试装和按批装包都复用它们，避免每试一条就重新遮盖整段规则。
function ruleLayout(numbered: NumberedFile[]) {
  const order = new Map<string, { target: InstructionTarget; index: number; text: string; bytes: number }>()
  for (const { source, rules } of numbered) {
    if (!isFileClearable(source)) continue
    for (const target of rules) {
      const text = ruleSectionLine(target)
      order.set(target.id, { target, index: order.size, text, bytes: Buffer.byteLength(text) })
    }
  }
  return { numbered, order }
}
type RuleLayout = ReturnType<typeof ruleLayout>

/**
 * 路由时装一批：候选是批内各成员入选和必带的并集。两条链（全局层、项目层）各 INSTRUCTION_MAX_BYTES，预算含文件抬头、标题行、规则号和正文；
 * 每份文件在它第一条规则装进去时扣一次抬头，装不下不扣。先装必带（按发现顺序、文件内顺序），再装其余（选中它的副本多的在前、分数和高的在前，
 * 再按发现顺序、文件内顺序）；一条装不下就跳过它接着试后面的。装完按发现顺序、文件内顺序输出。
 */
function packRouted(layout: RuleLayout, candidates: ReadonlyMap<string, Candidate>): { prompt: InstructionPrompt; missed: MissedRules } {
  const { numbered, order } = layout
  const position = (a: string, b: string) => order.get(a)!.index - order.get(b)!.index
  const ids = [...candidates.keys()]
  const required = ids.filter(id => candidates.get(id)!.isRequired).sort(position)
  const others = ids.filter(id => !candidates.get(id)!.isRequired).sort((a, b) =>
    candidates.get(b)!.selectors - candidates.get(a)!.selectors || candidates.get(b)!.scoreSum - candidates.get(a)!.scoreSum || position(a, b))
  const remaining = new Map([[true, INSTRUCTION_MAX_BYTES], [false, INSTRUCTION_MAX_BYTES]])
  const charged = new Set<InstructionSource>()
  const packed: string[] = []
  const missed: MissedRules = { required: [], others: [] }
  for (const id of [...required, ...others]) {
    const { target, bytes } = order.get(id)!
    const chain = target.source.layer === GLOBAL_SCOPE_KEY
    const cost = bytes + (charged.has(target.source) ? 0 : Buffer.byteLength(ruleSectionHeader(target.source)))
    if (cost > remaining.get(chain)!) {
      (candidates.get(id)!.isRequired ? missed.required as InstructionTarget[] : missed.others as InstructionTarget[]).push(target)
      continue
    }
    remaining.set(chain, remaining.get(chain)! - cost)
    charged.add(target.source)
    packed.push(id)
  }
  const targets = packed.sort(position).map(id => order.get(id)!.target)
  const text = numbered.map(({ source }) => {
    const lines = targets.filter(t => t.source === source)
    return lines.length === 0 ? '' : ruleSectionHeader(source) + lines.map(t => order.get(t.id)!.text).join('')
  }).join('')
  return { prompt: withNothingPicked({ text, targets }, numbered), missed }
}

/** 路由时一批的规则条：成员入选的和必带的，按 packRouted 装。 */
function routeBatch(
  layout: RuleLayout, records: readonly MemoryRecord[], scope: Scope,
  required: ReadonlyMap<string, ReadonlySet<string>>, selected: Map<MemoryRecord, Map<string, number>>,
): BatchRules {
  const candidates = new Map<string, Candidate>()
  const candidate = (id: string) => {
    let c = candidates.get(id)
    if (c === undefined) candidates.set(id, c = { isRequired: false, selectors: 0, scoreSum: 0 })
    return c
  }
  for (const r of records) {
    const own = required.get(copyKey({ scopeKey: r.scope === 'global' ? GLOBAL_SCOPE_KEY : r.workspacePath!, memoryId: r.id })) ?? new Set<string>()
    let scores = selected.get(r)
    if (!scores) selected.set(r, scores = selectRules(r, layout.numbered, scope, own))
    for (const [id, score] of scores) {
      const c = candidate(id)
      c.selectors++
      c.scoreSum += score
    }
    for (const id of own) candidate(id).isRequired = true
  }
  return { kind: 'found', ...packRouted(layout, candidates) }
}

/**
 * 一轮各批的规则条（与 batches 一一对应）。下列任一成立整轮不路由、每批都用兼容装法（fallback 给出原因）：
 * 全量大小不超过 ROUTE_MIN_BYTES；调用方不让（isRouteAllowed 为假：全部重查没做完）；账本条目或历史行为 undefined（读不全，必带算不出来）；
 * 路由计算抛错（error 带上原错误，交给调用方记日志）。不会一轮里部分批路由、部分批全带。没有指令文件、层取不到时每批原样带出这个状态。
 */
export function prepareRoundRules(input: {
  files: InstructionFiles
  scope: Scope
  batches: readonly (readonly MemoryRecord[])[]
  /** 同一轮的逐条试装和各批装包共用，按记录对象记入选分数。跨轮时规则编号和必带集合会变。 */
  selected?: Map<MemoryRecord, Map<string, number>>
  isRouteAllowed: boolean
  /** 同一次 listAllChecked 的条目；读不全或读取抛错为 undefined。 */
  entries: readonly PendingDecision[] | undefined
  /** 当前版本前缀、过了结构校验的历史行；库读不出为 undefined。 */
  history: readonly HistoryRow[] | undefined
  /** 这一轮输入里每份副本现在的行指纹。 */
  current: ReadonlyMap<string, string>
}): { batches: BatchRules[]; fallback?: RouteFallback; error?: unknown } {
  const { files } = input
  const compat = () => input.batches.map(() => compatRules(files))
  if (files.kind !== 'found') return { batches: compat() }
  if (fullRuleBytes(files.files) <= ROUTE_MIN_BYTES) return { batches: compat(), fallback: 'small' }
  if (!input.isRouteAllowed) return { batches: compat(), fallback: 'disallowed' }
  if (input.entries === undefined || input.history === undefined) return { batches: compat(), fallback: 'required-unknown' }
  try {
    const numbered = numberedRules(files.files)
    const required = requiredRules({ scope: input.scope, numbered, entries: input.entries, history: input.history, current: input.current })
    const layout = ruleLayout(numbered)
    const selected = input.selected ?? new Map()
    return { batches: input.batches.map(records => routeBatch(layout, records, input.scope, required, selected)) }
  } catch (error) {
    return { batches: compat(), fallback: 'error', error }
  }
}
