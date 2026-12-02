import { createHash } from 'node:crypto'
import { withinValidity } from '../record-freshness.ts'
import { maskSecrets } from '../secrets.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { GLOBAL_SCOPE_KEY } from '../scope.ts'
import type { RuleExceptionRow } from '../storage/checkup-cache.ts'
import { copyKey, scanContentFingerprint, scopeKeyOf } from './changeset.ts'
import { entryCopies, relationKey, sameMembers, type CopyRef, type EntryMember } from './decisions.ts'
import { instructionText, sourceOf, type InstructionFiles } from './instructions.ts'
import type { CopyEvidence } from './premise-check.ts'
import { kindOf, type BaselineTarget, type PendingDecision } from './schema.ts'

/**
 * 例外表的判定（纯函数）：从账本条目推出「项目 W 里，全局记忆 G 另有规定」的来源，按已经取得的证据判有效、失效、不知道，
 * 再在有效的来源里每个关系选一条写成一行；冻结时把读到的行和预读记录核对。不读文件、不读库，证据由调用方取好交进来。
 * 证据不够时宁可没有行，也不写可能错的行。
 */

/** 一份副本、一条规则、一个来源的三态。 */
export type EvidenceState = 'valid' | 'invalid' | 'unknown'

/** 注入时给另有规定的全局记忆加的标注：对方是规则时以指令文件为准，是项目记忆时以项目记忆为准。 */
export const EXCEPTION_NOTES = {
  rule: '（本项目另有规定，以指令文件为准）',
  memory: '（本项目另有规定，以项目记忆为准）',
} as const

/** 一个来源：哪条条目、用户裁的还是模型报的、W、全局记忆 G 的副本和它记下的扫描指纹，对方是 W 的规则或 W 的记忆副本。 */
export interface ExceptionSource {
  entry: PendingDecision
  isUser: boolean
  workspace: string
  memory: CopyRef & { fingerprint: string }
  counterpart: { kind: 'rule'; target: BaselineTarget } | { kind: 'memory'; copy: CopyRef; fingerprint: string }
}

/** 一次计算用的证据：一份副本的严格证据（全局用全局作用域的、W 的用 W 作用域的），规则一方按 ruleState 判好的三态，和这次固定的时刻。 */
export interface ExceptionEvidence {
  now: number
  copy(ref: CopyRef): CopyEvidence
  rule(target: BaselineTarget): EvidenceState
}

/**
 * 条目推出的来源，0 或 1 个。只认四种：用户把对规则的矛盾裁成例外；模型报的规则例外（未决或已忽略）；用户把横向矛盾裁成例外；
 * 模型报的横向例外（未决或已忽略）。规则的两种要求成员是全局副本、规则层是项目；横向的两种要求成员恰好一个全局副本、一个项目副本。
 * 所需的每份副本都要在条目的成员扫描指纹里。其余一律推不出。
 */
export function exceptionSourceOf(entry: PendingDecision): ExceptionSource | undefined {
  const kind = kindOf(entry)
  const verdict = entry.settled?.verdict
  const isUser = verdict === 'exception' && (kind === 'rule-conflict' || kind === 'conflict')
  const isModel = (kind === 'rule-exception' || kind === 'exception') && (verdict === undefined || verdict === 'dismiss')
  if (!isUser && !isModel) return undefined
  const copies = entryCopies(entry)
  if (copies.kind !== 'copies') return undefined
  const withFingerprint = (m: EntryMember) => {
    const ref = { scopeKey: m.label, memoryId: m.memoryId }
    const fingerprint = entry.memberScanFingerprints?.[copyKey(ref)]
    return fingerprint === undefined ? undefined : { ...ref, fingerprint }
  }
  if (kind === 'rule-conflict' || kind === 'rule-exception') {
    const t = entry.baselineTarget!
    const memory = withFingerprint(copies.members[0]!)
    if (copies.members[0]!.label !== GLOBAL_SCOPE_KEY || t.layer === GLOBAL_SCOPE_KEY || memory === undefined) return undefined
    return { entry, isUser, workspace: t.layer, memory, counterpart: { kind: 'rule', target: t } }
  }
  if (entry.baselineRef !== undefined || copies.members.length !== 2) return undefined
  const globals = copies.members.filter(m => m.label === GLOBAL_SCOPE_KEY)
  const projects = copies.members.filter(m => m.label !== GLOBAL_SCOPE_KEY)
  if (globals.length !== 1 || projects.length !== 1) return undefined
  const memory = withFingerprint(globals[0]!)
  const other = withFingerprint(projects[0]!)
  if (memory === undefined || other === undefined) return undefined
  const { fingerprint, ...copy } = other
  return { entry, isUser, workspace: copy.scopeKey, memory, counterpart: { kind: 'memory', copy, fingerprint } }
}

/**
 * 一份副本的三态：读到、在用、在有效期内、扫描指纹等于 fp 为有效；读到但有一项不成立、或读全了没有为失效；读不全为不知道。
 * fingerprintOf 算记录的扫描指纹，同一次计算里反复核对同一份记录的调用方可以传带缓存的。
 */
export function copyState(fp: string, evidence: CopyEvidence, now: number, fingerprintOf: (r: MemoryRecord) => string = scanContentFingerprint): EvidenceState {
  if (evidence.kind === 'unknown') return 'unknown'
  if (evidence.kind === 'absent') return 'invalid'
  const r = evidence.record
  return r.status === 'active' && withinValidity(r, now) && fingerprintOf(r) === fp ? 'valid' : 'invalid'
}

/**
 * 规则一方的三态：目标文件完整读到时，规则条里有这条为有效、没有为失效（不看是否整份发出、是不是去重掉的那份：去重文件也保存自己完整的规则条）；
 * 文件确实不在了（isGone，由调用方现做 isFileGone）为失效；其余（层取不到、文件读不出、发现结果里没有又证明不了不在）为不知道。
 */
export function ruleState(files: InstructionFiles, target: BaselineTarget, isGone: boolean): EvidenceState {
  const source = sourceOf(files, target.layer, target.file)
  if (source?.read === 'ok') return source.rules.some(r => r.ruleId === target.ruleId) ? 'valid' : 'invalid'
  return isGone ? 'invalid' : 'unknown'
}

/** 几方的合成：任一方失效就是失效；没有失效但有不知道就是不知道；都有效才有效。 */
function combine(states: readonly EvidenceState[]): EvidenceState {
  return states.includes('invalid') ? 'invalid' : states.includes('unknown') ? 'unknown' : 'valid'
}

/** 一个来源此刻的三态：全局记忆 G、对方（项目记忆 P 或规则）合成。 */
export function exceptionSourceState(source: ExceptionSource, ev: ExceptionEvidence): EvidenceState {
  const { memory, counterpart: c } = source
  return combine([
    copyState(memory.fingerprint, ev.copy(memory), ev.now),
    c.kind === 'rule' ? ev.rule(c.target) : copyState(c.fingerprint, ev.copy(c.copy), ev.now),
  ])
}

/** 矛盾条目还算数时覆盖模型报的例外：未决，或已结清为删一方、按方案处理、采纳梦境方案。不冲突、忽略、两条都留不算。 */
const CONTRADICTING_VERDICTS: readonly string[] = ['keep-left', 'keep-right', 'plan-applied', 'adopt']

/** 条目是矛盾：横向或对规则的冲突，或者原是冲突的「重要、等你定」；未决，或裁成了 CONTRADICTING_VERDICTS 之一。 */
function isContradiction(e: PendingDecision): boolean {
  const kind = kindOf(e)
  const isConflict = kind === 'conflict' || kind === 'rule-conflict' || (kind === 'important-pending' && e.dreamsHold?.fromKind === 'conflict')
  return isConflict && (e.settled === undefined || CONTRADICTING_VERDICTS.includes(e.settled.verdict))
}

/** 矛盾条目自己的证据：各成员按它记下的扫描指纹判（缺指纹的算不知道），对规则的再加规则一方。 */
function contradictionState(e: PendingDecision, ev: ExceptionEvidence): EvidenceState {
  const copies = entryCopies(e)
  if (copies.kind !== 'copies') return 'unknown'
  const states = copies.members.map((m): EvidenceState => {
    const ref = { scopeKey: m.label, memoryId: m.memoryId }
    const fp = e.memberScanFingerprints?.[copyKey(ref)]
    return fp === undefined ? 'unknown' : copyState(fp, ev.copy(ref), ev.now)
  })
  return combine(e.baselineTarget === undefined ? states : [...states, ev.rule(e.baselineTarget)])
}

/** 一个关系上的矛盾里有还算数的：有一条按这份证据不是失效（有效、不知道、缺指纹都算）。 */
function hasLiveContradiction(contradictions: readonly PendingDecision[], ev: ExceptionEvidence): boolean {
  return contradictions.some(e => contradictionState(e, ev) !== 'invalid')
}

/**
 * 模型报的例外（用户来源永远不被覆盖）被同一关系（sameMembers）上还算数的矛盾覆盖（见 hasLiveContradiction）。
 * 不比较任何时间字段：改判保留最初时刻、撤销删掉结清时刻，都表示不了先后。
 */
export function isOverriddenModelSource(source: ExceptionSource, entries: readonly PendingDecision[], ev: ExceptionEvidence): boolean {
  if (source.isUser) return false
  return hasLiveContradiction(entries.filter(e => isContradiction(e) && sameMembers(e, source.entry)), ev)
}

/** 来源的关系键（relationKey，同 sameMembers）。来源的条目都认得出成员，键一定有。 */
const relationOf = (s: ExceptionSource): string => relationKey(s.entry)!

/** 选择的先后：用户先于模型，同一级按条目 id 升序。时间字段不参与。 */
function bySelection(a: ExceptionSource, b: ExceptionSource): number {
  return Number(b.isUser) - Number(a.isUser) || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0)
}

/** 每个关系选一个来源：组内先用户后模型、同一级取条目 id 最小的。结果按同一先后排。 */
export function chooseSources(sources: readonly ExceptionSource[]): ExceptionSource[] {
  const chosen = new Map<string, ExceptionSource>()
  for (const s of [...sources].sort(bySelection)) if (!chosen.has(relationOf(s))) chosen.set(relationOf(s), s)
  return [...chosen.values()]
}

/** 一个来源写成的行：指纹取条目记下的（有效时它们等于此刻的）。 */
export function exceptionRowOf(source: ExceptionSource): RuleExceptionRow {
  const c = source.counterpart
  return {
    workspace: source.workspace, memoryId: source.memory.memoryId, memoryFingerprint: source.memory.fingerprint,
    counterpart: c.kind === 'rule' ? { kind: 'rule', file: c.target.file, ruleId: c.target.ruleId } : { kind: 'memory', memoryId: c.copy.memoryId, fingerprint: c.fingerprint },
  }
}

/**
 * W 此刻应有的行：账本里落在 W 的来源，先筛有效、去掉被覆盖的模型来源（isOverriddenModelSource 的规则），再每个关系选一个（chooseSources）写一行。
 * 矛盾条目先按关系键分组，每组还算不算数只判一次，计算量随条目数线性。时间字段不参与。账本读不全时调用方不调它（没有行）。
 */
export function exceptionRows(workspace: string, entries: readonly PendingDecision[], ev: ExceptionEvidence): RuleExceptionRow[] {
  const contradictions = new Map<string, PendingDecision[]>()
  for (const e of entries) {
    const key = isContradiction(e) ? relationKey(e) : undefined
    if (key === undefined) continue
    const group = contradictions.get(key)
    if (group === undefined) contradictions.set(key, [e])
    else group.push(e)
  }
  const isLive = new Map<string, boolean>()
  const isOverridden = (s: ExceptionSource): boolean => {
    if (s.isUser) return false
    const key = relationOf(s)
    if (!isLive.has(key)) isLive.set(key, hasLiveContradiction(contradictions.get(key) ?? [], ev))
    return isLive.get(key)!
  }
  const valid = entries.flatMap(e => exceptionSourceOf(e) ?? [])
    .filter(s => s.workspace === workspace && exceptionSourceState(s, ev) === 'valid' && !isOverridden(s))
  return chooseSources(valid).map(exceptionRowOf)
}

/**
 * 一条全局记忆在例外表里的项目集合：ok 是它的各行记的全局记忆指纹都相同（workspaces 排序去重，rows 是它的全部行）；
 * mixed 是指纹不一致（有的项目按旧内容同步、有的按新内容），这次说不准是哪一版的集合。项目集合只在这里算，不按对方、规则的证据增减。
 */
export type GlobalDefault = { kind: 'ok'; memoryFingerprint: string; workspaces: string[]; rows: RuleExceptionRow[] } | { kind: 'mixed' }

/** 按全局记忆 id 聚合整张例外表的行（见 GlobalDefault）。 */
export function globalDefaults(rows: readonly RuleExceptionRow[]): Map<string, GlobalDefault> {
  const grouped = new Map<string, RuleExceptionRow[]>()
  for (const row of rows) {
    const group = grouped.get(row.memoryId)
    if (group === undefined) grouped.set(row.memoryId, [row])
    else group.push(row)
  }
  const out = new Map<string, GlobalDefault>()
  for (const [memoryId, group] of grouped) {
    const memoryFingerprint = group[0]!.memoryFingerprint
    out.set(memoryId, group.every(r => r.memoryFingerprint === memoryFingerprint)
      ? { kind: 'ok', memoryFingerprint, workspaces: [...new Set(group.map(r => r.workspace))].sort(), rows: group }
      : { kind: 'mixed' })
  }
  return out
}

/** 「几个项目另有规定」卡的指纹：全局记忆的扫描指纹和排序去重后的项目集合，摘要算法同冲突指纹。全局记忆改了、换了项目都会变。 */
export function globalDefaultFingerprint(memoryFingerprint: string, workspaces: readonly string[]): string {
  return createHash('sha1').update(JSON.stringify([memoryFingerprint, [...new Set(workspaces)].sort()])).digest('hex')
}

/** 卡上快照文字最多几个码点：一行原话够认出是哪一句，项目多时卡也不会太长。 */
const SNAPSHOT_TEXT_MAX = 120

/**
 * 卡上快照文字（文件显示路径、原话）的净化，写快照和出视图都过它：按卡片口径遮高危密钥，空白和换行折成一个空格、去首尾空白，
 * 超过 120 个码点时截到前 119 个再接「…」，总长仍是 120，界面看得出截过；结果再过一遍不变。先遮盖后截断：跨过截断处的密钥截掉一半就认不出了。
 */
export function snapshotText(s: string): string {
  const chars = [...maskSecrets(s).replace(/\s+/g, ' ').trim()]
  return chars.length > SNAPSHOT_TEXT_MAX ? `${chars.slice(0, SNAPSHOT_TEXT_MAX - 1).join('')}…` : chars.join('')
}

/**
 * 规则条目上的出处（baselineRef，「文件：原文」整理后截断的形状）里的原文：以 instructionText(file) 加全角冒号整段开头时取后面的部分，
 * 否则为空串。按完整前缀比，文件名本身含全角冒号也取得出；前缀被截断、整理后对不上时取不出。
 */
export function ruleQuote(baselineRef: string, file: string): string {
  const prefix = `${instructionText(file)}：`
  return baselineRef.startsWith(prefix) ? baselineRef.slice(prefix.length) : ''
}

/**
 * 冻结时的核对：读到的 W 的行里，全局记忆在预读记录里、是全局那份且按行上的指纹有效，对方是记忆的还要 W 的那份在记录里且有效，才出标注。
 * 记录按冻结的预读（同 id 只留选中的一份）；找不到当不知道。同一条全局记忆有规则行和记忆行时只出规则句。规则一方不在这里核对。
 * 一次调用内记录按副本身份建索引，每份记录的扫描指纹最多算一次；已经得到规则句的全局记忆、已有记忆句时它的记忆行，都不再核对（改变不了结果）。
 */
export function exceptionNotes(workspace: string, rows: readonly RuleExceptionRow[], records: readonly MemoryRecord[], now: number): Map<string, string> {
  const byCopy = new Map<string, MemoryRecord>()
  for (const r of records) {
    const key = copyKey({ scopeKey: scopeKeyOf(r), memoryId: r.id })
    if (!byCopy.has(key)) byCopy.set(key, r)
  }
  const fingerprints = new Map<MemoryRecord, string>()
  const fingerprintOf = (r: MemoryRecord): string => {
    if (!fingerprints.has(r)) fingerprints.set(r, scanContentFingerprint(r))
    return fingerprints.get(r)!
  }
  const stateOf = (fp: string, ref: CopyRef): EvidenceState => {
    const r = byCopy.get(copyKey(ref))
    return copyState(fp, r === undefined ? { kind: 'unknown' } : { kind: 'found', record: r }, now, fingerprintOf)
  }
  const notes = new Map<string, string>()
  for (const row of rows) {
    const c = row.counterpart
    const held = notes.get(row.memoryId)
    if (held === EXCEPTION_NOTES.rule || (held !== undefined && c.kind === 'memory')) continue
    const isValid = stateOf(row.memoryFingerprint, { scopeKey: GLOBAL_SCOPE_KEY, memoryId: row.memoryId }) === 'valid'
      && (c.kind === 'rule' || stateOf(c.fingerprint, { scopeKey: workspace, memoryId: c.memoryId }) === 'valid')
    if (isValid) notes.set(row.memoryId, c.kind === 'rule' ? EXCEPTION_NOTES.rule : EXCEPTION_NOTES.memory)
  }
  return notes
}
