import type { MemoryRecord } from '../record-schema.ts'
import { GLOBAL_SCOPE_KEY, type Scope } from '../scope.ts'
import { copyKey } from './changeset.ts'
import { memberCopyKey, memberIdOf, ruleDigest, type FindingsRow, type ModelContext, type RowRule } from './checkup-plan.ts'
import { isFileClearable, type InstructionFiles, type InstructionTarget } from './instructions.ts'
import { prepareRoundRules, type HistoryRow } from './rule-routing.ts'
import type { Finding, PendingDecision } from './schema.ts'

/**
 * 体检结果库的行当证据用：一行是一次成功的调用，记着当时的成员和指纹、模型上下文、带出的规则清单和查出的发现。
 * 这里只按「行里记的」和「现在的」比，判断哪些记忆比过、哪些自身查过、哪些发现还算数、哪些行还有用。纯函数：不碰磁盘、不调模型。
 *
 * 口径：
 * - 有效行：模型上下文和现在一致，检查时刻不早于这一轮的全部重查水位（isValidRow），且过了结构校验（调用方给的就是 findingsRows 的结果）。
 * - 行里一个成员「还新」：它现在在这一轮里，行指纹（changeset.ts scanLineFingerprint）等于行里记的。
 * - 行带出了一条规则：清单里有这条规则（层、文件、ruleId），且记的摘要等于它现在的摘要（currentRuleDigests）。规则不在了、摘要变了都不算。
 *   行把一条规则「覆盖到」：带出了，或记为这一批被挤掉（摘要同样要等于现在的）。
 * - 取代按体检次：只有写它的那次体检开始得更晚的行，才能取代另一行里的发现；同一次体检的两行互不取代。
 * - 几行都能证明同一件事时，取检查时刻最晚的那一行；检查时刻相同按键的字典序大的，只为让结果不随输入顺序变。
 */

/** 一条规则的身份：层、文件、规则的内容标识。BaselineTarget、RowRule 都符合它。 */
export type RuleRef = Pick<RowRule, 'layer' | 'file' | 'ruleId'>

/** 规则身份的字符串键（currentRuleDigests 的键）。 */
export function ruleKey(r: RuleRef): string {
  return JSON.stringify([r.layer, r.file, r.ruleId])
}

/**
 * 这一轮每条可外发规则现在的摘要（ruleKey → ruleDigest）：只取读全、没被去重的文件里的规则，和写进行里的清单是同一个口径
 * （被去重的文件的规则发给模型时挂在留下的那份文件名下）。没有指令文件、层取不到时为空。
 */
export function currentRuleDigests(files: InstructionFiles): Map<string, string> {
  const out = new Map<string, string>()
  if (files.kind !== 'found') return out
  for (const source of files.files) {
    if (!isFileClearable(source)) continue
    for (const rule of source.rules) out.set(ruleKey({ layer: source.layer, file: source.file, ruleId: rule.ruleId }), ruleDigest(rule))
  }
  return out
}

/** 这一行是有效行：模型上下文（四项）和现在一致，检查时刻不早于全部重查水位。 */
export function isValidRow(row: FindingsRow, model: ModelContext, recheckBefore: number): boolean {
  const m = row.result.model
  return row.checkedAt >= recheckBefore && m.promptVersion === model.promptVersion && m.provider === model.provider
    && m.model === model.model && m.reasoningEffort === model.reasoningEffort
}

/**
 * 一份副本这一轮的「应带」和「能带」的规则。
 * - 应带：不路由时是全部可外发的规则；路由时是给这条记忆入选的加必带的（rule-routing.ts selectRules、requiredRules）。
 * - 能带：应带的里面，这条记忆单独装包在上限内装得出的（不路由时就是全带装法带出的那些）。自身查过没有按能带判。
 * 项目轮里的全局记忆两样都只算本项目层的规则：它和全局层那一格归全局轮。
 */
export interface Carry {
  due: RuleRef[]
  fit: RuleRef[]
}

/**
 * 这一轮每份副本的应带、能带（副本身份 → Carry），计划、覆盖、清库都用这一份。
 * 带法和这一轮发批用的同一个判断：把每条记忆当成单独一批交给 prepareRoundRules（路不路由、退回全带的条件都照它），
 * 这一批带出的就是能带，带出的加没装下的（必带和其余）就是应带。
 */
export function rulesToCarry(input: {
  files: InstructionFiles
  scope: Scope
  /** 这一轮过了准入的记忆。 */
  records: readonly MemoryRecord[]
  /** 同 prepareRoundRules，共用本轮的入选分数。 */
  selected?: Map<MemoryRecord, Map<string, number>>
  /** 同 prepareRoundRules：全部重查没做完时为假。 */
  isRouteAllowed: boolean
  entries: readonly PendingDecision[] | undefined
  history: readonly HistoryRow[] | undefined
  current: ReadonlyMap<string, string>
}): Map<string, Carry> {
  const { records, ...rest } = input
  const { batches } = prepareRoundRules({ ...rest, batches: records.map(r => [r]) })
  return new Map(records.map((r, i) => {
    const rules = batches[i]!
    if (rules.kind !== 'found') return [memberCopyKey(r), { due: [], fit: [] }]
    const isOwn = (t: InstructionTarget) => !(input.scope.kind === 'workspace' && r.scope === 'global' && t.source.layer === GLOBAL_SCOPE_KEY)
    const ref = (t: InstructionTarget): RuleRef => ({ layer: t.source.layer, file: t.source.file, ruleId: t.rule.ruleId })
    const fit = rules.prompt.targets.filter(isOwn).map(ref)
    const due = [...fit, ...rules.missed.required.filter(isOwn).map(ref), ...rules.missed.others.filter(isOwn).map(ref)]
    return [memberCopyKey(r), { due, fit }]
  }))
}

/** 一轮的证据输入。 */
export interface EvidenceInput {
  /** 这一轮库里过了结构校验（findingsRows）、当前提示词版本前缀的行。 */
  rows: readonly FindingsRow[]
  /** 这一轮现在的模型上下文。 */
  model: ModelContext
  /** 这一轮的全部重查水位（没有为 0）。 */
  recheckBefore: number
  /** 这一轮在用的记忆：副本身份 → 现在的行指纹。不在这里的副本（删了、过期了、读不到）什么都证明不了。 */
  current: ReadonlyMap<string, string>
  /** 这一轮每份在用副本的应带、能带（rulesToCarry），键和 current 相同。 */
  carry: ReadonlyMap<string, Carry>
  /** 这一轮现在的规则摘要（currentRuleDigests）。 */
  rules: ReadonlyMap<string, string>
}

/** 一轮的证据（evidenceOf 一次建好，下面各项都只读它）。返回行的，都给能证明的行里最新的那一行，没有为 undefined。 */
export interface Evidence {
  /** 有效行，从新到旧。 */
  readonly valid: readonly FindingsRow[]
  /** 两条记忆比过：有一个有效行里两条都还新。同一行里别的成员变了不影响。 */
  pairChecked(a: string, b: string): FindingsRow | undefined
  /** 一条记忆自身查过（单条问题和对规则的检查）：有一个有效行里它还新，并且它能带的每条规则这一行都覆盖到了（带出或被挤掉）。 */
  selfChecked(copy: string): FindingsRow | undefined
  /**
   * 现行发现：有效行里的发现，引用的记忆在那一行里都还新（对规则的发现另要求那一行带出了那条规则），且没有更晚一次体检的有效行
   * 重新查过同一组记忆（这组记忆在那一行里都还新；对规则的发现另要求那一行也带出了那条规则）。
   * 对规则的发现按发现记的作用域认那一份副本，其余按 id 认行里的成员。不去重，同一发现可能出自几行（视图按 publishedFindings 去重）。
   */
  findings(): Finding[]
  /**
   * 还有用的行（键）：这一轮在用的每条记忆，它自身查过的最新那一行；pairs 里每个候选组合，比过的最新那一行；有现行发现的行。
   * 不在结果里的行可以删：无效行、什么都证明不了的、能证明的都有更新的行证明了的。顺带同屏但不在 pairs 里的组合不算。
   */
  rowsInUse(input: { pairs: Iterable<readonly [string, string]> }): Set<string>
  /**
   * 这份副本和这条规则一起查过（清规则旧账用）：有一个有效、isReliable 为真的行里这份副本还新，且这一行带出了这条规则（被挤掉的不算）。
   * 指向被去重文件的目标由调用方先转到留下的那份文件上。
   */
  checkedTogether(copy: string, target: RuleRef, isReliable: (row: FindingsRow) => boolean): FindingsRow | undefined
}

/**
 * 整轮一批命中了库里的一行：这一轮现在的发现，和清库时要留下的行（键）。
 * 平时只有命中的这一行。范围里有读不出的文件时旧行不清，恢复之后会再命中较早的一行；这期间单独查过其中几条记忆的行更新，
 * 关于那几条的发现以更新的为准（同 Evidence.findings 的取代口径）。更新的行这时还不能清：清掉之后，下次命中的又是那条较早的结论。
 */
export function hitResults(input: Omit<EvidenceInput, 'model' | 'carry'> & { hit: FindingsRow }): { findings: Finding[]; keep: Set<string> } {
  const { hit, rows } = input
  const newer = rows.filter(row => row.result.scanStartedAt > hit.result.scanStartedAt && isValidRow(row, hit.result.model, input.recheckBefore)
    && row.members.some(([copy, fp]) => input.current.get(copy) === fp))
  const keep = new Set([hit, ...newer].map(row => row.key))
  if (newer.length === 0) return { findings: hit.result.findings, keep }
  // 只取发现，用不到各条应带的规则
  return { findings: evidenceOf({ ...input, rows: [hit, ...newer], model: hit.result.model, carry: new Map() }).findings(), keep }
}

export function evidenceOf(input: EvidenceInput): Evidence {
  const valid = input.rows.filter(row => isValidRow(row, input.model, input.recheckBefore))
    .sort((a, b) => b.checkedAt - a.checkedAt || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
  /** 摘要等于现在的那些规则的键。 */
  const currentKeys = (rules: readonly RowRule[]) => rules.flatMap((r) => {
    const key = ruleKey(r)
    return input.rules.get(key) === r.digest ? [key] : []
  })
  /** 每个有效行：还新的成员、带出的规则、覆盖到的规则（带出加被挤掉）。 */
  const facts = new Map(valid.map((row) => {
    const carried = new Set(currentKeys(row.result.rules))
    return [row, {
      fresh: new Set(row.members.flatMap(([copy, fp]) => (input.current.get(copy) === fp ? [copy] : []))),
      carried,
      covered: new Set([...carried, ...currentKeys(row.result.missed)]),
    }]
  }))
  const factsOf = (row: FindingsRow) => facts.get(row)!
  /** 副本 → 它还新的有效行，从新到旧。 */
  const byCopy = new Map<string, FindingsRow[]>()
  for (const row of valid) {
    for (const copy of factsOf(row).fresh) {
      let rows = byCopy.get(copy)
      if (rows === undefined) byCopy.set(copy, rows = [])
      rows.push(row)
    }
  }
  const rowsOf = (copy: string) => byCopy.get(copy) ?? []
  const carries = (row: FindingsRow, rule: RuleRef) => factsOf(row).carried.has(ruleKey(rule))

  const pairChecked = (a: string, b: string) => rowsOf(a).find(row => factsOf(row).fresh.has(b))
  const fitKeys = new Map<string, string[]>()
  const selfChecked = (copy: string) => {
    const rows = rowsOf(copy)
    if (rows.length === 0) return undefined
    let keys = fitKeys.get(copy)
    if (keys === undefined) fitKeys.set(copy, keys = input.carry.get(copy)!.fit.map(ruleKey))
    return rows.find(row => keys.every(k => factsOf(row).covered.has(k)))
  }

  /** 一条发现引用的副本（行里那一份）；认不出为 undefined。 */
  const copiesOf = (row: FindingsRow, f: Finding): string[] | undefined => {
    if (f.baselineTarget !== undefined) {
      const copy = copyKey({ scopeKey: f.memoryScope!, memoryId: f.memoryIds[0]! })
      return row.members.some(([c]) => c === copy) ? [copy] : undefined
    }
    return f.memoryIds.map(id => row.members.find(([c]) => memberIdOf(c) === id)![0])
  }
  const isCurrent = (row: FindingsRow, f: Finding) => {
    const copies = copiesOf(row, f)
    if (copies === undefined || !copies.every(c => factsOf(row).fresh.has(c))) return false
    const rule = f.baselineTarget
    if (rule !== undefined && !carries(row, rule)) return false
    const isRecheck = (newer: FindingsRow) => newer.result.scanStartedAt > row.result.scanStartedAt
      && copies.every(c => factsOf(newer).fresh.has(c)) && (rule === undefined || carries(newer, rule))
    return !rowsOf(copies[0]!).some(isRecheck)
  }
  const current = new Map(valid.map(row => [row, row.result.findings.filter(f => isCurrent(row, f))]))

  return {
    valid,
    pairChecked,
    selfChecked,
    findings: () => valid.flatMap(row => current.get(row)!),
    rowsInUse({ pairs }) {
      const keep = new Set(valid.flatMap(row => (current.get(row)!.length > 0 ? [row.key] : [])))
      for (const copy of input.current.keys()) {
        const row = selfChecked(copy)
        if (row !== undefined) keep.add(row.key)
      }
      for (const [a, b] of pairs) {
        const row = pairChecked(a, b)
        if (row !== undefined) keep.add(row.key)
      }
      return keep
    },
    checkedTogether: (copy, target, isReliable) => rowsOf(copy).find(row => isReliable(row) && carries(row, target)),
  }
}
